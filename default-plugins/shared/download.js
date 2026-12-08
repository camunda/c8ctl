import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	createWriteStream,
	existsSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { platform as osPlatform } from "node:os";
import { finished } from "node:stream/promises";
import { emitSetupProgress } from "./setup-progress.js";

export const DEFAULT_DOWNLOAD_MAX_RETRIES = 3;
export const DEFAULT_DOWNLOAD_RETRY_DELAY_MS = 2_000;
export const DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
const DEFAULT_PROGRESS_INTERVAL_MS = 5_000;
const DEFAULT_SLOW_DOWNLOAD_WARNING_AFTER_MS = 10_000;
const DEFAULT_SLOW_DOWNLOAD_THRESHOLD_BYTES_PER_SECOND = 512 * 1024;
const RESUME_METADATA_VERSION = 1;
const RESUME_METADATA_SUFFIX = ".resume.json";
const MB = 1024 * 1024;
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

export function formatMB(bytes) {
	return `${Math.floor(bytes / MB)} MB`;
}

function formatSize(bytes) {
	return bytes > 0 && bytes < MB
		? `${Math.max(1, Math.floor(bytes / 1024))} KB`
		: formatMB(bytes);
}

function formatMBPrecise(bytes) {
	return `${(bytes / MB).toFixed(1)} MB`;
}

function formatDuration(ms) {
	return ms >= 1000 ? `${Math.round(ms / 100) / 10}s` : `${Math.round(ms)}ms`;
}

function formatThroughput(bytes, ms) {
	return ms > 0 ? `${((bytes / MB) / (ms / 1000)).toFixed(1)} MB/s` : "n/a";
}

function formatEta(ms) {
	const seconds = Math.ceil(ms / 1000);
	return seconds < 60
		? `${seconds}s`
		: `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function downloadError(message, props = {}) {
	const { cause, ...rest } = props;
	return Object.assign(
		new Error(message, cause === undefined ? undefined : { cause }),
		rest,
	);
}

export function errorChain(error) {
	const chain = [];
	const seen = new Set();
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
				name: typeof current.name === "string" ? current.name : "Error",
				code: typeof current.code === "string" ? current.code : undefined,
				message:
					typeof current.message === "string"
						? current.message
						: String(current),
			});
			current = current.cause;
		} else {
			chain.push({ name: typeof current, code: undefined, message: String(current) });
			break;
		}
	}
	return chain;
}

function formatChainEntry({ name, code, message }) {
	return `${name}${code ? ` [${code}]` : ""}: ${message}`;
}

function rootCauseDetail(error) {
	const root = errorChain(error).at(-1);
	if (!root) return String(error);
	return root.code ? `${root.code}: ${root.message}` : root.message;
}

export function describeDownloadFailure(error) {
	if (typeof error?.reason === "string") return error.reason;
	const chain = errorChain(error);
	const codes = new Set(chain.map((entry) => entry.code).filter(Boolean));
	const has = (...candidates) => candidates.some((code) => codes.has(code));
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

function networkError(error) {
	const codes = errorChain(error).map((entry) => entry.code);
	return downloadError(describeDownloadFailure(error), {
		cause: error,
		reason: describeDownloadFailure(error),
		retryable: !codes.some((code) => code && TLS_ERROR_CODES.has(code)),
	});
}

function fileSystemError(error, targetFile) {
	return downloadError(
		`${targetFile ? `Could not save the download to ${targetFile}: ` : ""}${error.message}`,
		{
		cause: error,
		reason: error.message,
		retryable: false,
		fileSystem: true,
		},
	);
}

export function isRetryableDownloadError(error) {
	return error?.retryable === true;
}

function parseContentRange(value) {
	const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec((value || "").trim());
	if (!match) return null;
	return {
		start: Number(match[1]),
		end: Number(match[2]),
		total: match[3] === "*" ? 0 : Number(match[3]),
	};
}

function fileSizeOrZero(file) {
	try {
		const stats = statSync(file);
		return stats.isFile() ? stats.size : 0;
	} catch {
		return 0;
	}
}

export function redactUrl(value, fallback = "(invalid URL)") {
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

function invalidDownloadUrlReason(value) {
	let parsed;
	try {
		parsed = new URL(value);
	} catch {
		return "not a valid URL";
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return `unsupported protocol ${parsed.protocol} (use http or https)`;
	}
	if (parsed.username || parsed.password) {
		return "the URL contains credentials, which fetch() does not send";
	}
	return null;
}

function isHttpsProxyConfigured() {
	return Boolean(process.env.HTTPS_PROXY || process.env.https_proxy);
}

function isEnvProxyEnabled() {
	return process.env.NODE_USE_ENV_PROXY === "1";
}

function proxyHint() {
	if (isHttpsProxyConfigured() && !isEnvProxyEnabled()) {
		return (
			"HTTPS_PROXY is set, but Node.js only uses it when NODE_USE_ENV_PROXY=1 is set as well " +
			"(Node.js 22.21+ or 24.5+). Set NODE_USE_ENV_PROXY=1 and try again."
		);
	}
	return "Behind a proxy? Set HTTPS_PROXY together with NODE_USE_ENV_PROXY=1 (Node.js 22.21+ or 24.5+).";
}

function mirrorHint(mirrorEnvVar) {
	const override = process.env[mirrorEnvVar];
	if (override) {
		return (
			`${mirrorEnvVar} points the download at ${redactUrl(override)}. ` +
			`Make sure that server is reachable, or unset it to use the official Camunda download.`
		);
	}
	return `Use a mirror: set ${mirrorEnvVar} to a base URL with the same layout as the official Camunda download.`;
}

function buildDownloadFailureMessage({
	error,
	url,
	sourceName,
	attempts,
	connected,
	maxBytesReceived,
	total,
	targetFile,
	downloadDirectoryEnvVar,
	keptFileNote,
	extraHints,
	mirrorEnvVar,
}) {
	const codes = errorChain(error).map((entry) => entry.code).filter(Boolean);

	if (error?.fileSystem === true) {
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
			`Received ${formatSize(maxBytesReceived)}${total > 0 ? ` of ${formatSize(total)}` : ""} before giving up` +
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

function resumeMetadataPath(targetFile) {
	return `${targetFile}${RESUME_METADATA_SUFFIX}`;
}

function urlFingerprint(url) {
	return createHash("sha256").update(url).digest("hex");
}

function removeFileIfPresent(path) {
	try {
		rmSync(path, { force: true });
	} catch (error) {
		if (existsSync(path)) throw fileSystemError(error);
	}
}

function discardIncompleteDownload(targetFile) {
	removeFileIfPresent(targetFile);
	removeFileIfPresent(resumeMetadataPath(targetFile));
}

function readResumeMetadata(targetFile, url) {
	const metadataPath = resumeMetadataPath(targetFile);
	if (!existsSync(targetFile)) {
		if (existsSync(metadataPath)) removeFileIfPresent(metadataPath);
		return { metadata: null, reason: null };
	}

	let stats;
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
			reason: "the partial download has no saved ETag or Last-Modified validator",
		};
	}

	let metadata;
	try {
		metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
	} catch {
		return { metadata: null, reason: "its saved validator is invalid" };
	}
	if (
		typeof metadata !== "object" ||
		metadata === null ||
		metadata.version !== RESUME_METADATA_VERSION ||
		metadata.urlFingerprint !== urlFingerprint(url)
	) {
		return {
			metadata: null,
			reason: "the download URL changed or its saved metadata is invalid",
		};
	}
	if (
		(metadata.validatorType !== "etag" &&
			metadata.validatorType !== "last-modified") ||
		typeof metadata.validator !== "string" ||
		metadata.validator.length === 0 ||
		/[\r\n]/.test(metadata.validator) ||
		!Number.isSafeInteger(metadata.total) ||
		metadata.total < 0 ||
		(metadata.total > 0 && size > metadata.total)
	) {
		return { metadata: null, reason: "its saved validator is invalid" };
	}
	return { metadata, reason: null };
}

function writeResumeMetadata(targetFile, url, validator, total) {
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

function responseValidator(response) {
	const etag = response.headers.get("etag");
	if (etag && !etag.startsWith("W/")) {
		return { type: "etag", value: etag };
	}
	const lastModified = response.headers.get("last-modified");
	return lastModified ? { type: "last-modified", value: lastModified } : null;
}

function sameValidator(first, second) {
	return (
		first !== null &&
		second !== null &&
		first.type === second.type &&
		first.value === second.value
	);
}

function emitDownloadProgress(phase, label, state, success, startedAt) {
	let speedBytesPerSecond;
	let etaSeconds;
	if (phase === "progress" && typeof startedAt === "number") {
		const elapsedMs = Date.now() - startedAt;
		speedBytesPerSecond =
			elapsedMs > 0
				? Math.round((state.attemptBytes * 1000) / elapsedMs)
				: undefined;
		const remaining = state.total - state.written;
		etaSeconds =
			state.total > 0 &&
			remaining > 0 &&
			typeof speedBytesPerSecond === "number" &&
			speedBytesPerSecond > 0
				? Math.ceil(remaining / speedBytesPerSecond)
				: undefined;
	}
	const event = {
		version: 1,
		type: "download",
		phase,
		label,
		received: state.written,
		total: state.total,
		...(phase === "end" ? { success } : {}),
		...(typeof speedBytesPerSecond === "number" &&
		Number.isSafeInteger(speedBytesPerSecond) &&
		speedBytesPerSecond > 0
			? { speedBytesPerSecond }
			: {}),
		...(typeof etaSeconds === "number" && Number.isSafeInteger(etaSeconds)
			? { etaSeconds }
			: {}),
	};
	if (typeof state.onSetupProgress === "function") state.onSetupProgress(event);
	else emitSetupProgress(event);
}

function reportDownloadProgress({
	state,
	logger,
	startedAt,
	progressIntervalMs,
	label,
	emitConsoleProgress,
}) {
	const now = Date.now();
	const percentage =
		state.total > 0 ? Math.floor((state.written / state.total) * 100) : 0;
	const stepReached =
		state.total > 0 && percentage >= state.reportedPercent + PROGRESS_STEP_PERCENT;
	const intervalPassed =
		now - state.reportedAt >= progressIntervalMs &&
		state.written > state.reportedBytes;
	if (!stepReached && !intervalPassed) return;

	if (emitConsoleProgress) {
		const elapsed = Date.now() - startedAt;
		const rate = formatThroughput(state.attemptBytes, elapsed);
		const remaining = state.total - state.written;
		const eta =
			state.total > 0 &&
			remaining > 0 &&
			state.attemptBytes > 0 &&
			elapsed > 0
				? `, ETA ${formatEta((remaining * elapsed) / state.attemptBytes)}`
				: "";
		logger.info(
			state.total > 0
				? `//> ${percentage}% (${formatMBPrecise(state.written)} / ${formatMBPrecise(state.total)}) at ${rate}${eta}`
				: `//> ${formatMBPrecise(state.written)} (total size unknown) at ${rate}`,
		);
	}
	emitDownloadProgress("progress", label, state, undefined, startedAt);
	state.reportedPercent = percentage;
	state.reportedBytes = state.written;
	state.reportedAt = now;
}

function warnIfDownloadIsSlow({
	state,
	logger,
	startedAt,
	warningAfterMs,
	thresholdBytesPerSecond,
	mirrorEnvVar,
	manualDownloadUrl,
}) {
	if (state.slowWarningShown || state.totalBytesReceived <= 0) {
		return;
	}
	const elapsed = Date.now() - startedAt;
	if (elapsed < warningAfterMs || elapsed <= 0) return;
	const averageBytesPerSecond = state.totalBytesReceived / (elapsed / 1000);
	if (averageBytesPerSecond >= thresholdBytesPerSecond) return;

	state.slowWarningShown = true;
	const averageSpeed = `${(averageBytesPerSecond / MB).toFixed(2)} MB/s`;
	// With an unknown total (chunked response) there is no ETA to give.
	const timing =
		state.total > 0
			? `; estimated total time ${formatEta((state.total / averageBytesPerSecond) * 1000)} (${formatEta((Math.max(0, state.total - state.written) / averageBytesPerSecond) * 1000)} remaining)`
			: "";
	logger.warn(
		`Download is slower than expected: average speed ${averageSpeed}${timing}. ` +
			`Try a faster network; ${proxyHint()} ${mirrorHint(mirrorEnvVar)} ` +
			`Or download manually from ${redactUrl(manualDownloadUrl)}.`,
	);
}

function invalidUrlError(url, reason, mirrorEnvVar) {
	return downloadError(
		`Cannot download from ${redactUrl(url)}: ${reason}.` +
			(process.env[mirrorEnvVar] ? ` Check ${mirrorEnvVar}.` : ""),
		{ reason, retryable: false },
	);
}

function sleep(ms, signal) {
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
	slowDownloadThresholdBytesPerSecond =
		DEFAULT_SLOW_DOWNLOAD_THRESHOLD_BYTES_PER_SECOND,
	mirrorEnvVar = "C8CTL_C8RUN_DOWNLOAD_URL",
	downloadDirectoryEnvVar = "C8RUN_CACHE_DIR",
	manualDownloadUrl = url,
	manualDownloadHint,
	extraHints = [],
	signal,
	emitConsoleProgress = true,
	includeHttpFailureHints = false,
	onProgress,
	onSetupProgress,
}) {
	const invalid = invalidDownloadUrlReason(url);
	if (invalid) throw invalidUrlError(url, invalid, mirrorEnvVar);
	const initialResume = readResumeMetadata(targetFile, url);
	if (initialResume.reason) {
		logger.info(
			`Discarding the incomplete download because ${initialResume.reason}; restarting from the beginning.`,
		);
		discardIncompleteDownload(targetFile);
	}

	const state = {
		written: initialResume.metadata ? fileSizeOrZero(targetFile) : 0,
		total: initialResume.metadata?.total ?? 0,
		validator: initialResume.metadata
			? {
					type: initialResume.metadata.validatorType,
					value: initialResume.metadata.validator,
				}
			: null,
		etag: initialResume.metadata?.validator ?? null,
		reportedPercent: 0,
		reportedBytes: initialResume.metadata ? fileSizeOrZero(targetFile) : 0,
		reportedAt: Date.now(),
		connected: false,
		maxBytesReceived: initialResume.metadata ? fileSizeOrZero(targetFile) : 0,
		attemptBytes: 0,
		totalBytesReceived: 0,
		slowWarningShown: false,
		onSetupProgress,
	};
	const startedAt = Date.now();
	const verboseLog = verbose
		? (message) =>
				logger.info(`[verbose] ${message}`, {
					stream: "stderr",
					essential: true,
				})
		: () => {};
	const totalAttempts = maxRetries + 1;
	const hints = [
		...(manualDownloadHint
			? [manualDownloadHint]
			: manualDownloadUrl
				? [`Download manually from ${redactUrl(manualDownloadUrl)}.`]
				: []),
		...extraHints,
	];

	if (verbose) {
		const proxyVars = PROXY_ENV_VARS.filter((name) => process.env[name]).map(
			(name) =>
				name.toLowerCase() === "no_proxy"
					? `${name}=${process.env[name]}`
					: `${name}=${redactUrl(process.env[name], "(set)")}`,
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
			`Retry policy: up to ${maxRetries} retries (backoff starting at ${formatDuration(retryDelayMs)}), ` +
				`stall timeout ${formatDuration(stallTimeoutMs)}`,
		);
	}

	emitDownloadProgress("start", label, state);
	onProgress?.({
				received: state.written,
				total: state.total,
				transferred: state.totalBytesReceived,
			});

	let lastError;
	let attempt = 0;
	let retriesUsed = 0;
	while (true) {
		attempt += 1;
		const attemptStartedAt = Date.now();
		state.attemptBytes = 0;
		verboseLog(`Attempt ${attempt}/${totalAttempts} started`);
		try {
			await downloadAttempt({
				url,
				targetFile,
				state,
				stallTimeoutMs,
				progressIntervalMs,
				logger,
				verboseLog,
				startedAt: attemptStartedAt,
				slowDownloadWarningAfterMs,
				slowDownloadThresholdBytesPerSecond,
				mirrorEnvVar,
				manualDownloadUrl,
				downloadStartedAt: startedAt,
				signal,
				label,
				emitConsoleProgress,
				onProgress,
			});
			const elapsed = Date.now() - attemptStartedAt;
			verboseLog(
				`Attempt ${attempt}/${totalAttempts} completed after ${formatDuration(elapsed)}: ` +
					`${formatMBPrecise(state.attemptBytes)} received (${formatThroughput(state.attemptBytes, elapsed)}), ` +
					`${formatMBPrecise(state.written)} total`,
			);
			removeFileIfPresent(resumeMetadataPath(targetFile));
			emitDownloadProgress("end", label, state, true);
			return { bytes: state.written, etag: state.etag };
		} catch (error) {
			lastError = error;
			const elapsed = Date.now() - attemptStartedAt;
			verboseLog(
				`Attempt ${attempt}/${totalAttempts} failed after ${formatDuration(elapsed)}: ` +
					`${formatMBPrecise(state.attemptBytes)} received in this attempt, ${formatMBPrecise(state.written)} on disk`,
			);
			const chain = errorChain(error);
			chain.forEach((entry, index) =>
				verboseLog(
					`${index === 0 ? "Error details" : "  caused by"}: ${formatChainEntry(entry)}`,
				),
			);

			if (error?.restartFromZero === true) continue;
			if (
				signal?.aborted ||
				!isRetryableDownloadError(error) ||
				retriesUsed >= maxRetries
			) {
				break;
			}

			retriesUsed += 1;
			const delay = retryDelayMs * 2 ** (retriesUsed - 1);
			const reason = describeDownloadFailure(error);
			const resumable = state.written > 0 && state.validator !== null;
			const next = resumable
				? `, resuming from ${formatSize(state.written)}...`
				: state.written > 0
					? ", restarting from the beginning (the server did not send an ETag or Last-Modified header, so the download cannot be resumed safely)..."
					: "...";
			logger.warn(
				state.written > 0
					? `Download interrupted at ${formatSize(state.written)}${state.total > 0 ? ` / ${formatSize(state.total)}` : ""} (${reason}). ` +
							`Retrying (${retriesUsed}/${maxRetries}) in ${formatDuration(delay)}${next}`
					: `Download failed (${reason}). Retrying (${retriesUsed}/${maxRetries}) in ${formatDuration(delay)}...`,
			);
			if (!resumable) {
				state.written = 0;
				state.validator = null;
				state.etag = null;
			}
			try {
				await sleep(delay, signal);
			} catch (sleepError) {
				if (!signal?.aborted) throw sleepError;
				lastError = downloadError(
					signal.reason instanceof Error
						? signal.reason.message
						: "download interrupted",
					{ cause: sleepError, reason: "download interrupted", retryable: false },
				);
				break;
			}
		}
	}

	const bytesOnDisk = fileSizeOrZero(targetFile);
	if (bytesOnDisk > 0) state.written = bytesOnDisk;
	let keptFileNote;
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
			keptFileNote =
				`The incomplete download could not be removed (${cleanupError.code ?? cleanupError.message}); delete it yourself: ${targetFile}`;
		}
	}
	if (!existsSync(targetFile)) {
		try {
			removeFileIfPresent(resumeMetadataPath(targetFile));
		} catch {
			// Keep the original download error; the sidecar stays for manual cleanup.
		}
	}
	emitDownloadProgress("end", label, state, false);

	if (lastError?.status !== undefined && !isRetryableDownloadError(lastError)) {
		const statusError = Object.assign(lastError, { keptFileNote });
		if (!includeHttpFailureHints) throw statusError;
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
				extraHints: hints,
				mirrorEnvVar,
			}),
			{
				cause: lastError,
				attempts: attempt,
				status: lastError.status,
				keptFileNote,
			},
		);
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
			extraHints: hints,
			mirrorEnvVar,
		}),
		{ cause: lastError, attempts: attempt, keptFileNote },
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
}) {
	const invalid = invalidDownloadUrlReason(url);
	if (invalid) throw invalidUrlError(url, invalid, mirrorEnvVar);

	let lastError;
	let attempt = 0;
	let retriesUsed = 0;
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
				error?.retryable === undefined && !signal?.aborted
					? networkError(error)
					: error;
			if (
				signal?.aborted ||
				!isRetryableDownloadError(lastError) ||
				retriesUsed >= maxRetries
			) {
				break;
			}
			retriesUsed += 1;
			const delay = retryDelayMs * 2 ** (retriesUsed - 1);
			logger?.warn(
				`Could not reach ${sourceName} (${describeDownloadFailure(lastError)}). ` +
					`Retrying (${retriesUsed}/${maxRetries}) in ${formatDuration(delay)}...`,
			);
			try {
				await sleep(delay, signal);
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
			maxBytesReceived: 0,
			total: 0,
			targetFile: undefined,
			downloadDirectoryEnvVar: undefined,
			keptFileNote: undefined,
			extraHints: [
				...(manualDownloadUrl
					? [`Download manually from ${redactUrl(manualDownloadUrl)}.`]
					: []),
				...extraHints,
			],
			mirrorEnvVar,
		}),
		{ cause: lastError, attempts: attempt },
	);
}

async function downloadAttempt({
	url,
	targetFile,
	state,
	stallTimeoutMs,
	progressIntervalMs,
	logger,
	verboseLog,
	startedAt,
	slowDownloadWarningAfterMs,
	slowDownloadThresholdBytesPerSecond,
	mirrorEnvVar,
	manualDownloadUrl,
	downloadStartedAt,
	signal,
	label,
	emitConsoleProgress,
	onProgress,
}) {
	const controller = new AbortController();
	const requestSignal = signal
		? AbortSignal.any([signal, controller.signal])
		: controller.signal;
	let stallTimer;
	let stalled = false;
	const armStallTimer = () => {
		clearTimeout(stallTimer);
		stallTimer = setTimeout(() => {
			stalled = true;
			controller.abort();
		}, stallTimeoutMs);
	};
	const disarmStallTimer = () => clearTimeout(stallTimer);
	const classify = (error) => {
		if (stalled) {
			const reason = `no data received for ${formatDuration(stallTimeoutMs)}`;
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
		...(resume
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

	let response;
	armStallTimer();
	try {
		response = await fetch(url, { headers, signal: requestSignal });
	} catch (error) {
		throw classify(error);
	} finally {
		disarmStallTimer();
	}
	state.connected = true;

	const header = (name) => response.headers.get(name);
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
			discardIncompleteDownload(targetFile);
			state.written = 0;
			state.total = 0;
			state.validator = null;
			state.etag = null;
			state.reportedPercent = 0;
			state.reportedBytes = 0;
			logger.info(
				"The saved download was discarded because the server's validator changed; restarting from the beginning.",
			);
			throw downloadError("the server's validator changed", {
				reason: "the server's validator changed",
				retryable: true,
				restartFromZero: true,
			});
		}
		if (!resume || !range || range.start !== state.written || encoded) {
			await discardBody();
			if (resume) {
				discardIncompleteDownload(targetFile);
				state.written = 0;
				state.total = 0;
				state.validator = null;
				state.etag = null;
				logger.info(
					"The saved download was discarded because the server sent an unexpected byte range; restarting from the beginning.",
				);
				throw downloadError("the server sent an unexpected byte range", {
					reason: "the server sent an unexpected byte range",
					retryable: true,
					restartFromZero: true,
				});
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
			discardIncompleteDownload(targetFile);
			state.written = 0;
			state.total = 0;
			state.validator = null;
			state.etag = null;
			logger.info(
				"The saved download was discarded because the server rejected the resume request (HTTP 416); restarting from the beginning.",
			);
			throw downloadError(
				"the server rejected the request to resume the download (HTTP 416)",
				{
					status: 416,
					reason: "the server rejected the request to resume the download (HTTP 416)",
					retryable: true,
					restartFromZero: true,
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

	onProgress?.({
				received: state.written,
				total: state.total,
				transferred: state.totalBytesReceived,
			});
	const fileStream = createWriteStream(targetFile, {
		flags: append ? "a" : "w",
	});
	let fileError;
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
			let chunk;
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
			state.maxBytesReceived = Math.max(
				state.maxBytesReceived,
				state.written,
			);
			reportDownloadProgress({
				state,
				logger,
				startedAt,
				progressIntervalMs,
				label,
				emitConsoleProgress,
			});
			warnIfDownloadIsSlow({
				state,
				logger,
				startedAt: downloadStartedAt,
				warningAfterMs: slowDownloadWarningAfterMs,
				thresholdBytesPerSecond: slowDownloadThresholdBytesPerSecond,
				mirrorEnvVar,
				manualDownloadUrl,
			});
			onProgress?.({
				received: state.written,
				total: state.total,
				transferred: state.totalBytesReceived,
			});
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
				? `the download ended early (received ${formatSize(state.written)} of ${formatSize(expected)})`
				: `the download is larger than announced (${formatSize(state.written)} instead of ${formatSize(expected)})`;
		if (state.written > expected) state.written = 0;
		throw downloadError(reason, { reason, retryable: true });
	}
}

export function formatErrorWithCause(error) {
	const base = `${error}`;
	if (error?.cause === undefined || error?.cause === null) return base;
	const detail = rootCauseDetail(error);
	return base.includes(detail) ? base : `${base} (cause: ${detail})`;
}

export function quoteForHint(path, platform = osPlatform()) {
	if (platform === "win32") {
		return /^[\w.:\\/-]+$/.test(path) ? path : `"${path}"`;
	}
	return /^[\w@%+=:,./-]+$/.test(path)
		? path
		: `'${path.replaceAll("'", "'\\''")}'`;
}
