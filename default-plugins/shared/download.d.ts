import type { Logger } from "../../src/core/index.ts";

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
	onSetupProgress?: (event: unknown) => void;
};

export const DEFAULT_DOWNLOAD_MAX_RETRIES: number;
export const DEFAULT_DOWNLOAD_RETRY_DELAY_MS: number;
export const DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS: number;
export function downloadWithRetry(
	options: DownloadWithRetryOptions,
): Promise<DownloadResult>;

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
export function fetchTextWithRetry(
	options: FetchTextWithRetryOptions,
): Promise<string>;
export function describeDownloadFailure(error: unknown): string;
export function errorChain(
	error: unknown,
): Array<{ name: string; code?: string; message: string }>;
export function formatErrorWithCause(error: unknown): string;
export function isRetryableDownloadError(error: unknown): boolean;
export function quoteForHint(path: string, platform?: string): string;
export function formatMB(bytes: number): string;
export function redactUrl(value: string, fallback?: string): string;
