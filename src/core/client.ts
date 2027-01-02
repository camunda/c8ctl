/**
 * SDK client factory using resolved configuration
 */

import { format } from "node:util";
import type {
	CamundaClient,
	CamundaOptions,
	createCamundaClient as CreateCamundaClient,
} from "@camunda8/orchestration-cluster-api";
import { C8ctlError } from "./c8ctl-error.ts";
import {
	type ClusterConfig,
	resolveClusterConfig,
	setHeaderCaseInsensitive,
} from "./config.ts";
import { resolveEnvBaseUrl } from "./env-address.ts";
import { normalizeToError } from "./errors.ts";
import { restBase, trimTrailingSlashes } from "./gateway-base.ts";
import { getLogger, isRecord } from "./logger.ts";
import {
	redactJson,
	redactText,
	redactUrl,
	sanitizeTerminalText,
} from "./redact.ts";
import { c8ctl } from "./runtime.ts";
import { type UserLogin, userLoginAuthorization } from "./user-login.ts";

/**
 * The SDK's client factory. The SDK's main entry is the largest module c8ctl
 * evaluates, so core does not import it as a value: a run that never
 * creates a client (`--version`, `help`, …) never evaluates it. The services
 * layer registers the factory when it loads (`services/client.ts`), and the
 * CLI loads it with `loadClusterSdk()` before it dispatches a command, so
 * `createClient` stays synchronous for plugins.
 */
let clusterClientFactory: typeof CreateCamundaClient | undefined;

/** Register the SDK's `createCamundaClient` (done by the services layer). */
export function registerClusterSdk(factory: typeof CreateCamundaClient): void {
	clusterClientFactory = factory;
}

/** Load the SDK's client factory, once, so `createClient` can run. */
export async function loadClusterSdk(): Promise<void> {
	if (clusterClientFactory) return;
	const sdk = await import("@camunda8/orchestration-cluster-api");
	clusterClientFactory ??= sdk.createCamundaClient;
}

function clusterSdk(): typeof CreateCamundaClient {
	if (!clusterClientFactory) {
		throw new Error(
			"The Camunda SDK is not loaded: await loadClusterSdk() before createClient()",
		);
	}
	return clusterClientFactory;
}

type SdkLogTransport = NonNullable<
	NonNullable<CamundaOptions["log"]>["transport"]
>;

/**
 * Route all SDK log events to stderr. The SDK's default transport uses
 * `console.log` for info/debug/trace, which writes to stdout and corrupts
 * machine-readable output (e.g. `--json`). stdout is reserved for command
 * results; diagnostics always go to stderr.
 *
 * Every line goes through the core redactor first: with `--verbose`
 * the SDK dumps its hydrated config and traces every request URL, which can
 * carry a query token or the password of a scheme-less address. Terminal
 * control sequences are stripped before redaction (`redactText` does both),
 * every URL query is masked, and `knownUrls` (the configured addresses,
 * including scheme-less ones free text cannot recognise) are replaced by
 * their redacted form. Structured arguments (the hydrated config) are
 * redacted field by field with `redactJson` before formatting, so an
 * address the SDK already rewrote (`***@host/x?token=…`) is still masked.
 */
export function createSdkStderrLogTransport(
	knownUrls: readonly (string | undefined)[] = [],
): SdkLogTransport {
	const known = knownUrls.filter(
		(u): u is string => typeof u === "string" && u.trim() !== "",
	);
	const spellings = [
		...new Set(
			known.flatMap((u) => {
				const t = u.trim();
				// Telemetry may print an address without its query value, so
				// the part before the query is a known spelling too.
				const base = t.split(/[?#]/)[0];
				return [u, t, trimTrailingSlashes(t), base, trimTrailingSlashes(base)];
			}),
		),
	];
	// A telemetry formatter may cut an address at a `?`, `#`, `=` or `&`
	// that sits inside its password (`user:pw?part=v@host` prints as
	// `user:pw?part`). Such a cut carries no `@`, so the shared redactor
	// skips it. Every longer cut starts with the shortest one that still
	// holds the `:`, and the match below swallows the token that follows
	// it, so that shortest cut (plus the full userinfo, for a password with
	// whitespace) covers them all: at most two patterns per spelling, so
	// the pattern grows linearly with the address, never quadratically.
	const derived = [
		...new Set(
			known
				// Arguments are terminal-sanitized before the mask runs, so
				// derive cuts from the sanitized spelling too.
				.flatMap((u) => [u, sanitizeTerminalText(u)])
				.flatMap(serializedForms)
				.flatMap((t): (readonly [string, string])[] => {
					const at = t.lastIndexOf("@");
					const colon = t.indexOf(":");
					if (at < 0 || colon < 0 || colon > at) return [];
					let first = at;
					for (let i = colon + 1; i < at; i++) {
						if ("?#=&".includes(t[i])) {
							first = i;
							break;
						}
					}
					// Each cut carries the rest of the userinfo: the SDK only drops
					// characters from it (query values), so what follows the cut
					// uses only these characters, spaces and quotes included.
					return [
						[t.slice(0, first), t.slice(first, at)],
						[t.slice(0, at), ""],
					] as const;
				}),
		),
	];
	// The SDK telemetry serializes an address through the WHATWG URL
	// parser, which lowercases a scheme-like prefix, strips tabs and
	// newlines and percent-encodes control characters, so cuts come from
	// both the raw and the serialized spelling and match case-insensitively.
	// A cut is followed by the rest of the SDK-transformed password (e.g.
	// `&pwSecret` once query values were dropped), so mask the cut together
	// with what follows it: any non-delimiter character, and any character
	// of the rest of that password (so a space, quote or angle bracket
	// inside the password does not end the mask).
	const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const escapeClass = (s: string) => s.replace(/[\\\]^-]/g, "\\$&");
	const alternatives = [
		...new Set(
			derived.map(([cut, rest]) => {
				const chars = [...new Set(rest)].join("");
				const tail =
					chars === ""
						? `[^\\s"<>]*`
						: `(?:[^\\s"<>]|[${escapeClass(chars)}])*`;
				return `${escapeRe(cut)}${tail}`;
			}),
		),
	];
	// Longest cut first, so a longer known spelling wins the alternation.
	const derivedRe =
		alternatives.length > 0
			? new RegExp(
					`(?:${alternatives.sort((a, b) => b.length - a.length).join("|")})`,
					"gi",
				)
			: undefined;
	const maskDerived = (text: string): string =>
		derivedRe ? text.replace(derivedRe, "***") : text;
	// A complete known address is replaced by its redacted form before any
	// cut-only fallback runs: its query value may hold quotes or whitespace
	// the fallback cannot see the end of. Longest spelling first.
	const fullSpellings = [
		...new Set(
			known
				.flatMap((u) => [u, sanitizeTerminalText(u)])
				.flatMap(serializedForms)
				.filter((t) => t !== ""),
		),
	].sort((a, b) => b.length - a.length);
	const maskKnown = (text: string): string => {
		let out = text;
		for (const t of fullSpellings)
			if (out.includes(t)) out = out.split(t).join(redactUrl(t, "***"));
		return out;
	};
	// Mask derived cuts before query masking can alter them (`?first`
	// becoming `?***` would stop the cut from matching), on both the raw
	// and the terminal-sanitized text.
	const maskTerminal = (text: string): string =>
		maskDerived(maskKnown(sanitizeTerminalText(maskDerived(maskKnown(text)))));
	return (evt) => {
		const tag = `[camunda-sdk][${evt.level}]${evt.scope ? `[${evt.scope}]` : ""}`;
		const options = { knownUrls: spellings, query: "all" } as const;
		const raw =
			evt.code === undefined
				? evt.args
				: [`${evt.code}:`, ...evt.args, evt.data ?? ""];
		const parts = raw.map((p) =>
			p !== null && typeof p === "object"
				? // Mask derived cuts on a copy of the original strings first:
					// field redaction would otherwise destroy the prefix a cut
					// needs. The copy leaves the SDK event untouched.
					maskStrings(
						redactJson(maskedCopy(p, maskTerminal), options),
						maskDerived,
					)
				: typeof p === "string"
					? maskDerived(redactText(maskTerminal(p), options))
					: p,
		);
		// Redact complete URLs first (their query needs the URL spelling),
		// then the cut-prefix fallback, then once more for what remains.
		const line = redactText(
			maskDerived(redactText(maskTerminal(format(tag, ...parts)), options)),
			options,
		);
		process.stderr.write(`${line}\n`);
	};
}

/**
 * Apply `mask` to every string in a redacted JSON copy, so a nested
 * string gets the derived-spelling mask before `format` escapes it
 * (doubled backslashes would no longer match the derived prefix).
 */
function maskStrings(
	value: unknown,
	mask: (s: string) => string,
	seen: WeakSet<object> = new WeakSet(),
): unknown {
	if (typeof value === "string") return mask(value);
	if (Array.isArray(value)) {
		if (seen.has(value)) return value;
		seen.add(value);
		return value.map((v) => maskStrings(v, mask, seen));
	}
	// `redactJson` returns fresh Error copies: mask their text in place so
	// their non-enumerable message and stack stay visible.
	// Every retained own property (`cause`, aggregate `errors`, `detail`,
	// enumerable or not) is masked too; `seen` guards cyclic causes.
	if (value instanceof Error) {
		if (seen.has(value)) return value;
		seen.add(value);
		for (const key of Object.getOwnPropertyNames(value)) {
			const desc = Object.getOwnPropertyDescriptor(value, key);
			if (!desc || !("value" in desc) || !desc.writable) continue;
			try {
				Reflect.set(value, key, maskStrings(desc.value, mask, seen));
			} catch {
				// A frozen or exotic property stays as it is.
			}
		}
		return value;
	}
	if (isRecord(value))
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [
				mask(k),
				maskStrings(v, mask, seen),
			]),
		);
	return value;
}

/** Error fields the shared serializer keeps; others are never traversed. */
const COPIED_ERROR_FIELDS = [
	"name",
	"message",
	"stack",
	"code",
	"status",
	"type",
	"title",
	"detail",
	"instance",
	"cause",
	"errors",
];
const COPY_MAX_DEPTH = 8;
const COPY_MAX_NODES = 256;

function readSafely(value: object, key: string): unknown {
	try {
		return Reflect.get(value, key);
	} catch {
		return undefined;
	}
}

/**
 * A deep copy of `value` with `mask` applied to every string (keys
 * included), bounded like the shared serializer (depth and node caps).
 * Errors keep only the fields the serializer keeps, read without
 * invoking a throwing getter, so the original object is never mutated and
 * the copy never throws.
 */
function maskedCopy(value: unknown, mask: (s: string) => string): unknown {
	let nodes = 0;
	const seen = new WeakMap<object, unknown>();
	const walk = (v: unknown, depth: number): unknown => {
		if (typeof v === "string") return mask(v);
		if (v === null || typeof v !== "object") return v;
		const prior = seen.get(v);
		if (prior !== undefined) return prior;
		if (depth >= COPY_MAX_DEPTH || ++nodes > COPY_MAX_NODES)
			return "[truncated]";
		if (Array.isArray(v)) {
			const out: unknown[] = [];
			seen.set(v, out);
			const len = readSafely(v, "length");
			const n = typeof len === "number" ? len : 0;
			for (let i = 0; i < n && nodes <= COPY_MAX_NODES; i++)
				out.push(walk(readSafely(v, String(i)), depth + 1));
			return out;
		}
		if (v instanceof Error) {
			const copy: Error = Object.create(Object.getPrototypeOf(v));
			seen.set(v, copy);
			for (const key of COPIED_ERROR_FIELDS) {
				if (!Object.hasOwn(v, key) && !(key in v)) continue;
				const item = walk(readSafely(v, key), depth + 1);
				if (item === undefined) continue;
				Object.defineProperty(copy, key, {
					value: item,
					writable: true,
					configurable: true,
					enumerable: Object.prototype.propertyIsEnumerable.call(v, key),
				});
			}
			return copy;
		}
		if (isRecord(v)) {
			const out: Record<string, unknown> = {};
			seen.set(v, out);
			let keys: string[] = [];
			try {
				keys = Object.keys(v);
			} catch {
				// An exotic object without readable keys copies as empty.
			}
			for (const k of keys) {
				if (nodes > COPY_MAX_NODES) break;
				out[mask(k)] = walk(readSafely(v, k), depth + 1);
			}
			return out;
		}
		return v;
	};
	return walk(value, 0);
}

function sdkEnvAddresses(
	env: Record<string, string | undefined>,
): (string | undefined)[] {
	return [
		env.CAMUNDA_REST_ADDRESS,
		env.CAMUNDA_BASE_URL,
		env.CAMUNDA_OAUTH_URL,
	];
}

/** An address as given (trimmed) and as the WHATWG URL parser serializes it. */
function serializedForms(address: string): string[] {
	const t = address.trim();
	const forms = [t];
	try {
		forms.push(new URL(t).href);
	} catch {
		// Not parseable: telemetry cannot have serialized it either.
	}
	return forms;
}

/** The SDK log transport without configured addresses (see above). */
export const sdkStderrLogTransport: SdkLogTransport =
	createSdkStderrLogTransport();

/** The fetch-compatible function type the SDK accepts via `CamundaOptions.fetch`. */
type FetchFn = NonNullable<CamundaOptions["fetch"]>;

/**
 * Normalize a base URL the same way constructing a `Request` from it would:
 * the WHATWG URL parser lowercases the host and applies its own formatting
 * (default ports, etc). `Request.url` in the fetch wrapper below always
 * reflects that normalized form — even when the SDK's own internal
 * `CAMUNDA_REST_ADDRESS` string keeps the caller's original casing — so
 * comparing against a base derived from the raw, un-parsed `baseUrl` string
 * can silently fail to match a profile whose `--baseUrl` has an
 * uppercase/mixed-case host. Falls back to a plain trim when `baseUrl`
 * isn't a parseable absolute URL; requests built from it would already be
 * failing elsewhere in that case.
 */
function normalizeBaseUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim();
	try {
		return trimTrailingSlashes(new URL(trimmed).toString());
	} catch {
		return trimTrailingSlashes(trimmed);
	}
}

/**
 * Wrap a fetch implementation so every request made under a gateway-fronted
 * profile carries its custom headers and, when `exactBaseUrl` is set,
 * targets the profile's base URL exactly instead of the SDK's auto-suffixed
 * one.
 *
 * The SDK (`@camunda8/orchestration-cluster-api`) appends `/v2` to
 * `CAMUNDA_REST_ADDRESS` whenever it does not already end with `/v2` or
 * `/v2/`, with no config flag to disable it. The `fetch` hook receives the
 * already-built `Request` (after auth headers have been applied), so
 * rewriting its URL there — replacing the SDK-computed base with the raw
 * `baseUrl` — is the only interception point available without forking the
 * SDK. `sdkComputedBase` mirrors the SDK's own suffixing rule exactly, so
 * it always matches the prefix the SDK actually built.
 *
 * `sdkComputedBase` is derived from `strippedBase` (never a trailing
 * slash), not the raw trimmed `baseUrl`: the SDK's own internal config
 * merge strips exactly one trailing slash before building request URLs, so
 * a `baseUrl` ending in `/v2/` would otherwise leave `sdkComputedBase` one
 * character longer than the real prefix, eating the endpoint path's
 * leading `/` on rewrite (`.../v2process-instances/search`).
 */
export function buildGatewayFetch(opts: {
	baseUrl: string;
	headers?: Record<string, string>;
	exactBaseUrl?: boolean;
	delegate?: FetchFn;
}): FetchFn {
	const delegate: FetchFn =
		opts.delegate ?? ((input, init) => fetch(input, init));
	const headerEntries = Object.entries(opts.headers ?? {});

	const strippedBase = normalizeBaseUrl(opts.baseUrl);
	const sdkComputedBase = restBase(strippedBase);

	// When baseUrl already ends in /v2, the SDK never appends anything, so
	// rewriting would always produce the same URL the request already has.
	// Skip the whole URL-rewrite branch for such a profile — computed once
	// here rather than per request — so exactBaseUrl on a baseUrl that
	// already ends in /v2 costs nothing beyond the header injection below
	// (no body buffering, no Request reconstruction, on every request).
	const needsUrlRewrite = opts.exactBaseUrl && strippedBase !== sdkComputedBase;

	return async (input, init) => {
		let request =
			input instanceof Request && init === undefined
				? input
				: new Request(input, init);

		if (needsUrlRewrite) {
			// Require a path boundary (not just a string prefix) so a base
			// that happens to be a textual prefix of an unrelated longer
			// path can never match.
			const boundary = request.url.charAt(sdkComputedBase.length);
			const matchesComputedBase =
				request.url.startsWith(sdkComputedBase) &&
				(boundary === "" ||
					boundary === "/" ||
					boundary === "?" ||
					boundary === "#");

			if (matchesComputedBase) {
				const exactUrl =
					strippedBase + request.url.slice(sdkComputedBase.length);
				// GET/HEAD requests cannot carry a body — the fetch spec
				// throws if one is passed, even a nullish stream reference.
				const hasBody = request.method !== "GET" && request.method !== "HEAD";
				// Buffer the body (rather than passing the live stream
				// through) so the new Request doesn't need Node's
				// `duplex: "half"` option.
				const body = hasBody ? await request.arrayBuffer() : undefined;
				request = new Request(exactUrl, {
					method: request.method,
					headers: request.headers,
					body,
					redirect: request.redirect,
					signal: request.signal,
				});
			}
		}

		for (const [name, value] of headerEntries) {
			request.headers.set(name, value);
		}

		// Forward the caller's signal in the fetch init, not only on the
		// Request: undici links a Request's signal to its source signal
		// through a WeakRef in undici, so after GC an abort on
		// the source no longer reaches the fetch and the socket stays open.
		return init?.signal
			? delegate(request, { signal: init.signal })
			: delegate(request);
	};
}

/**
 * The auth strategy actually used for a resolved config: an explicit
 * `authStrategy` wins; otherwise it is derived from complete credential sets
 * (OAuth before Basic). Shared by SDK construction and manual header
 * resolution so both paths authenticate identically.
 */
export function effectiveAuthStrategy(config: {
	authStrategy?: "NONE" | "BASIC" | "OAUTH";
	clientId?: string;
	clientSecret?: string;
	username?: string;
	password?: string;
}): "NONE" | "BASIC" | "OAUTH" {
	if (config.authStrategy) return config.authStrategy;
	if (config.clientId && config.clientSecret) return "OAUTH";
	if (config.username && config.password) return "BASIC";
	return "NONE";
}

/**
 * Create a Camunda 8 cluster client with resolved configuration
 */
export function createClient(
	profileFlag?: string,
	additionalSdkConfig: Partial<CamundaOptions> = {},
): CamundaClient {
	const config = resolveClusterConfig(profileFlag);
	// Only when no profile is selected and the env names a cluster does the
	// connection come from CAMUNDA_* env vars (resolution step 3). Otherwise
	// the config came from a profile, which must be self-contained: the SDK
	// would fill every key c8ctl leaves unset (OAuth URL, audience, tenant,
	// mTLS, …) from process.env.
	try {
		return createClientFromConfig(config, {
			logLevel: cliSdkLogLevel(),
			...(connectionFromEnv(profileFlag)
				? {}
				: { env: profileSdkEnv(process.env) }),
			additionalSdkConfig,
		});
	} catch (error) {
		throw invalidConnection(error);
	}
}

/**
 * The SDK rejects an incomplete configuration with a
 * `CamundaConfigurationError`; its issues name configuration keys only.
 * Any other error is returned unchanged.
 */
export function invalidConnection(error: unknown): unknown {
	if (!isRecord(error) || error.name !== "CamundaConfigurationError") {
		return error;
	}
	const issues = Array.isArray(error.errors)
		? error.errors.filter(isRecord).map((issue) => ({
				code: issue.code,
				...(issue.key === undefined ? {} : { key: issue.key }),
				message: issue.message,
			}))
		: [];
	return new C8ctlError(
		"invalid-connection",
		normalizeToError(error, "Invalid cluster configuration").message,
		{ cause: error, details: { issues } },
	);
}

/**
 * Whether the CLI's connection for `profileFlag` comes from CAMUNDA_* env
 * vars (no profile selected and the env names a cluster). Every other
 * connection comes from a profile and must not read CAMUNDA_* vars.
 */
export function connectionFromEnv(profileFlag?: string): boolean {
	return (
		profileFlag === undefined &&
		!c8ctl.activeProfile &&
		resolveEnvBaseUrl() !== undefined
	);
}

/**
 * The environment the CLI hands the SDK for `profileFlag`'s connection:
 * `process.env` when the connection comes from it, otherwise the
 * profile-safe subset (see `profileSdkEnv`).
 */
export function cliSdkEnv(
	profileFlag?: string,
): Record<string, string | undefined> {
	return connectionFromEnv(profileFlag)
		? process.env
		: profileSdkEnv(process.env);
}

/**
 * `CAMUNDA_*` variables that are user settings rather than connection
 * settings, so a profile's client still reads them: the SDK log level and
 * the job-worker transport (Falcon) settings plugins rely on.
 */
export const PROFILE_SAFE_SDK_ENV_KEYS: ReadonlySet<string> = new Set([
	"CAMUNDA_SDK_LOG_LEVEL",
	"CAMUNDA_WORKER_TRANSPORT",
	"CAMUNDA_FALCON_CONNECT_TIMEOUT_MS",
]);

/**
 * The environment the SDK may read for a client built from a profile: every
 * `CAMUNDA_*` variable is removed so none can mix into the profile's
 * connection, except the user settings in `PROFILE_SAFE_SDK_ENV_KEYS`.
 */
export function profileSdkEnv(
	env: Record<string, string | undefined>,
): Record<string, string | undefined> {
	const result: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(env)) {
		if (key.startsWith("CAMUNDA_") && !PROFILE_SAFE_SDK_ENV_KEYS.has(key)) {
			continue;
		}
		result[key] = value;
	}
	return result;
}

/**
 * The SDK log level the CLI uses: trace with --verbose, debug when c8ctl
 * debug logging is enabled, otherwise silent — unless the user set
 * CAMUNDA_SDK_LOG_LEVEL (then `undefined`, so the SDK reads it).
 */
export function cliSdkLogLevel(): SdkLogLevel | undefined {
	if (c8ctl.verbose) return "trace";
	if (getLogger().debugEnabled) return "debug";
	if (!process.env.CAMUNDA_SDK_LOG_LEVEL) return "silent";
	return undefined;
}

/** SDK log level, as `CAMUNDA_SDK_LOG_LEVEL` accepts it. */
export type SdkLogLevel =
	"silent" | "error" | "warn" | "info" | "debug" | "trace";

/**
 * Create a client from an already resolved cluster configuration.
 *
 * Reads no runtime state. Embedders pass `env: {}` so the SDK does not pick
 * up `CAMUNDA_*` variables of the host process, and their own `fetch` for
 * proxies and certificates.
 */
export function createClientFromConfig(
	config: ClusterConfig,
	{
		logLevel,
		env,
		fetch: hostFetch,
		additionalSdkConfig = {},
	}: {
		logLevel?: SdkLogLevel;
		env?: Record<string, string | undefined>;
		fetch?: FetchFn;
		additionalSdkConfig?: Partial<CamundaOptions>;
	} = {},
): CamundaClient {
	// Build config object for the SDK
	const sdkConfig: Partial<CamundaOptions["config"]> = {
		// Trim before the SDK sees it: the SDK appends `/v2` unless the address
		// ends in `/v2` or `/v2/`, so `/V2//` would become `/V2/v2` and the
		// sent requests would disagree with `--dry-run`'s preview.
		CAMUNDA_REST_ADDRESS: trimTrailingSlashes(config.baseUrl.trim()),
	};

	// An explicit CAMUNDA_AUTH_STRATEGY (surfaced on the resolved config)
	// wins over the strategy derived from whichever credentials are present
	// — e.g. an SDK `.env` with CAMUNDA_AUTH_STRATEGY=NONE must stay
	// unauthenticated even if stale credentials sit alongside it. The
	// credential keys are passed through unconditionally: the SDK merges its
	// config over process.env, so omitting them here would not stop it from
	// picking the same CAMUNDA_* variables up itself, and leaving them in
	// keeps the resolution visible in one place.
	// A user login replaces them all. A caller that brings its own connection
	// or authentication does not use the profile's login either.
	const userLogin =
		additionalSdkConfig.config || additionalSdkConfig.authProvider
			? undefined
			: config.userLogin;
	const machine: Partial<ClusterConfig> = userLogin ? {} : config;
	if (machine.clientId) {
		sdkConfig.CAMUNDA_CLIENT_ID = machine.clientId;
	}
	if (machine.clientSecret) {
		sdkConfig.CAMUNDA_CLIENT_SECRET = machine.clientSecret;
	}
	if (machine.audience) {
		sdkConfig.CAMUNDA_TOKEN_AUDIENCE = machine.audience;
	}
	if (machine.oAuthUrl) {
		sdkConfig.CAMUNDA_OAUTH_URL = machine.oAuthUrl;
	}
	if (machine.scope) {
		sdkConfig.CAMUNDA_OAUTH_SCOPE = machine.scope;
	}
	if (machine.username) {
		sdkConfig.CAMUNDA_BASIC_AUTH_USERNAME = machine.username;
	}
	if (machine.password) {
		sdkConfig.CAMUNDA_BASIC_AUTH_PASSWORD = machine.password;
	}

	if (userLogin) {
		// The SDK calls an `onAuthHeaders` hook, and calls it again after a
		// 401, only with a strategy other than NONE. The hook replaces this
		// value or throws before the request is sent.
		sdkConfig.CAMUNDA_AUTH_STRATEGY = "BEARER";
		sdkConfig.CAMUNDA_BEARER_TOKEN = "user-login";
	} else {
		sdkConfig.CAMUNDA_AUTH_STRATEGY = effectiveAuthStrategy(config);
	}

	if (logLevel) {
		sdkConfig.CAMUNDA_SDK_LOG_LEVEL = logLevel;
	}

	const delegate = additionalSdkConfig.fetch ?? hostFetch;
	// Redact the addresses the SDK actually uses: `additionalSdkConfig` may
	// override both `config` and `env`.
	const effectiveConfig: Record<string, unknown> = {
		...sdkConfig,
		...(additionalSdkConfig.config ?? {}),
	};
	const effectiveEnv = additionalSdkConfig.env ?? env ?? process.env;
	const configAddress = (k: string): string | undefined => {
		const v = effectiveConfig[k];
		return typeof v === "string" ? v : undefined;
	};
	const options: Partial<CamundaOptions> = {
		config: sdkConfig,
		...(env === undefined ? {} : { env }),
		...(hostFetch === undefined ? {} : { fetch: hostFetch }),
		...additionalSdkConfig,
		log: {
			transport: createSdkStderrLogTransport([
				config.baseUrl,
				config.oAuthUrl,
				configAddress("CAMUNDA_REST_ADDRESS"),
				configAddress("CAMUNDA_OAUTH_URL"),
				// The SDK reads these from its env (process.env by default).
				...sdkEnvAddresses(effectiveEnv),
			]),
			...additionalSdkConfig.log,
		},
	};

	// Only wrap fetch when the profile actually needs it — profiles that
	// don't set headers or exactBaseUrl must behave exactly as before.
	const hasHeaders = !!(
		config.headers && Object.keys(config.headers).length > 0
	);
	if (hasHeaders || config.exactBaseUrl) {
		options.fetch = buildGatewayFetch({
			baseUrl: config.baseUrl,
			headers: config.headers,
			exactBaseUrl: config.exactBaseUrl,
			delegate,
		});
	}

	const client = clusterSdk()(options);
	if (userLogin) authenticateWithLogin(client, userLogin, delegate);
	if (hasHeaders && config.headers) {
		forwardCustomHeadersToAuth(client, config.headers);
	}
	if (options.fetch) gatewayFetches.set(client, options.fetch);
	if (config.exactBaseUrl) exactBaseClients.add(client);
	return client;
}

/** Refreshes the user's token and returns the new `Authorization` value. */
export type UserLoginRefresh = (signal?: AbortSignal) => Promise<string>;

/** The refresh of each client that authenticates with a user login. */
const loginRefreshes = new WeakMap<CamundaClient, UserLoginRefresh>();

/** The refresh of `client`, if it authenticates with a user login. */
export function userLoginRefreshOf(
	client: CamundaClient,
): UserLoginRefresh | undefined {
	return loginRefreshes.get(client);
}

/**
 * Send the user's token with every request of the client. After a 401, the
 * SDK calls the hook again and sends the request once more with the
 * refreshed token.
 */
function authenticateWithLogin(
	client: CamundaClient,
	login: UserLogin,
	tokenFetch: FetchFn | undefined,
): void {
	const authorization = (forceRefresh: boolean, signal?: AbortSignal) =>
		userLoginAuthorization({
			login,
			targetUrl: client.getConfig().restAddress,
			forceRefresh,
			...(tokenFetch && { fetch: tokenFetch }),
			...(signal && { signal }),
		});
	client.onAuthHeaders(async (headers, context) => ({
		...headers,
		Authorization: await authorization(context?.reason === "unauthorized"),
	}));
	// The SDK's own refresh only knows client credentials. A caller that sends
	// requests itself (mcp-proxy) refreshes, then reads `getAuthHeaders()`.
	Object.defineProperty(client, "forceAuthRefresh", {
		configurable: true,
		writable: true,
		value: async () => (await authorization(true)).slice("Bearer ".length),
	});
	loginRefreshes.set(client, (signal) => authorization(true, signal));
}

/**
 * Make the client's `getAuthHeaders()` include the profile's custom headers.
 * REST requests get them from the gateway fetch, but the Falcon job-stream
 * socket authenticates with `getAuthHeaders()` alone, so without this a
 * gateway-fronted profile would authenticate over REST and not over Falcon.
 * Custom headers apply last, as in the gateway fetch, so they may replace
 * `Authorization`.
 */
function forwardCustomHeadersToAuth(
	client: CamundaClient,
	custom: Record<string, string>,
): void {
	const base = client.getAuthHeaders.bind(client);
	Object.defineProperty(client, "getAuthHeaders", {
		configurable: true,
		writable: true,
		value: async () => {
			const headers = { ...(await base()) };
			for (const [name, value] of Object.entries(custom)) {
				setHeaderCaseInsensitive(headers, name, value);
			}
			return headers;
		},
	});
}

/** The fetch each client created here sends its requests with. */
const gatewayFetches = new WeakMap<CamundaClient, FetchFn>();

/** Clients built from a config with `exactBaseUrl` set. */
const exactBaseClients = new WeakSet<CamundaClient>();

/**
 * Whether `client` targets its REST base URL exactly: the SDK's
 * `restAddressExact` (e.g. `CAMUNDA_REST_ADDRESS_EXACT`) or a gateway
 * profile's `exactBaseUrl` — the same rule `restAddressExactForProfile`
 * applies to previews.
 */
export function clientRestAddressExact(client: CamundaClient): boolean {
	return (
		client.getConfig().restAddressExact === true || exactBaseClients.has(client)
	);
}

/**
 * The fetch `client` sends its requests with, when c8ctl gave it one (a
 * gateway profile's custom headers and `exactBaseUrl` rewrite, or the
 * host's fetch). A request made outside the SDK for the same connection
 * (`rawRequest`) uses it, so it reaches the same URL with the same headers.
 */
export function clientFetchOf(client: CamundaClient): FetchFn | undefined {
	return gatewayFetches.get(client);
}

/**
 * Default page size for cursor-based pagination when fetching all results.
 */
export const DEFAULT_PAGE_SIZE = 100;

/**
 * Default upper bound on the total number of items fetched.
 * Prevents runaway memory usage on very large result sets.
 */
export const DEFAULT_MAX_ITEMS = 1_000_000;

/**
 * Paginated API response shape (the page metadata lives alongside items).
 * Matches the SDK 8.9+ SearchQueryResponse structure where page fields are
 * required but cursors are nullable.
 */
type PagedResponse<T> = {
	items: T[];
	page: {
		totalItems: number | bigint;
		endCursor: string | null;
		startCursor: string | null;
		hasMoreTotalItems: boolean;
	};
};

export type { PagedResponse };

/**
 * Fetch all pages from a Camunda 8 search endpoint using cursor-based
 * pagination. The caller supplies a search function that accepts a filter
 * object (with an optional `page` property) and returns a paged response.
 *
 * @param searchFn  – the SDK search method to call (e.g. `client.searchProcessInstances`)
 * @param filter    – base filter object; a `page` property will be merged in
 * @param pageSize  – items per page (default 100)
 * @param maxItems  – stop after collecting this many items (default 1 000 000)
 * @returns all collected items across every page (up to maxItems)
 */
/** Consistency options passed to every search call in fetchAllPages */
export type SearchConsistencyOpts = { consistency: { waitUpToMs: number } };

export async function fetchAllPages<
	T,
	F extends Record<string, unknown> = Record<string, unknown>,
>(
	searchFn: (
		filter: F & { page?: Record<string, unknown> },
		opts: SearchConsistencyOpts,
	) => Promise<PagedResponse<T>>,
	filter: F,
	pageSize = DEFAULT_PAGE_SIZE,
	maxItems = DEFAULT_MAX_ITEMS,
	signal?: AbortSignal,
	options: {
		offset?: boolean;
		/**
		 * Do not stop at `totalItems`: some searches (e.g. the latest version
		 * of each process definition on Camunda 8.8) report the size of the
		 * page there; see `.github/SDK_GAPS.md`. Pages until one is empty or
		 * has no cursor.
		 */
		ignoreTotal?: boolean;
		/** Where to start: a caller's `after` cursor or `from` offset. */
		start?: { after?: string; from?: number };
	} = {},
): Promise<T[]> {
	const allItems: T[] = [];
	let cursor: string | undefined = options.start?.after || undefined;
	// Offset-only searches (e.g. statistics) return no cursor: page by `from`.
	const startFrom =
		cursor === undefined && (options.start?.from ?? 0) > 0
			? options.start?.from
			: undefined;
	let from: number | undefined = startFrom;
	const seenCursors = new Set<string>();
	const consistencyOpts = { consistency: { waitUpToMs: 0 } };

	do {
		const pageFilter = {
			...filter,
			page: {
				limit: pageSize,
				...(cursor ? { after: cursor } : {}),
				...(from !== undefined ? { from } : {}),
			},
		};

		const result = await withAbort(
			() => searchFn(pageFilter, consistencyOpts),
			signal,
		);

		if (result.items.length) {
			allItems.push(...result.items);
		}

		if (allItems.length >= maxItems) {
			allItems.length = maxItems;
			break;
		}

		const endCursor = result.page.endCursor;
		const totalItems = Number(result.page.totalItems);

		const offset = startFrom ?? 0;
		// totalItems counts the whole result set, so count the items skipped by
		// a starting offset too (also after switching to cursor paging).
		if (!options.ignoreTotal && offset + allItems.length >= totalItems) break;
		if (!result.items.length) break;
		if (!endCursor) {
			// No cursor: with `offset`, continue by `from` while the total says
			// more items exist (offset-only searches, e.g. statistics).
			if (!options.offset || cursor !== undefined) break;
			if (!Number.isFinite(totalItems)) break;
			from = offset + allItems.length;
			continue;
		}
		if (seenCursors.has(endCursor)) break;

		seenCursors.add(endCursor);
		cursor = endCursor;
		// The API pages by offset XOR cursor: never send both.
		from = undefined;
		// biome-ignore lint/correctness/noConstantCondition: intentional infinite loop with multiple break conditions
	} while (true);

	return allItems;
}

/**
 * Run a request under `signal`. Rejects with the signal's reason when it
 * is aborted before or while the request runs, and cancels the SDK's
 * request (`CancelablePromise.cancel()`), so it is not left running.
 * Cancelling a mutation that was already sent does not undo it.
 */
export async function withAbort<T>(
	start: () => Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T> {
	if (!signal) return start();
	signal.throwIfAborted();
	const request = start();
	let onAbort = () => {};
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () => {
			if ("cancel" in request && typeof request.cancel === "function") {
				request.cancel();
			}
			reject(signal.reason);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
	// The losing side of the race must not surface as an unhandled rejection.
	request.catch(() => {});
	try {
		return await Promise.race([request, aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/**
 * Resolve authentication headers for a given profile. Returns a
 * Record<string, string> containing the Authorization header (and
 * Content-Type). Acquires an OAuth token if OAuth credentials are configured.
 *
 * Call once per command invocation and reuse across paginated requests to avoid
 * redundant token fetches.
 */
export async function resolveAuthHeaders(
	profile?: string,
): Promise<Record<string, string>> {
	return authHeadersForConfig(resolveClusterConfig(profile));
}

/**
 * The request headers that authenticate as `config`: `Content-Type`, the
 * `Authorization` of its auth strategy (an OAuth client-credentials token
 * is fetched with `fetchImpl`) or the token of its user login for
 * `request.targetUrl`, then its custom headers. Reads nothing but
 * `config`, so a caller that resolved a profile without the environment
 * (an extension) cannot pick up ambient `CAMUNDA_*` credentials.
 */
export async function authHeadersForConfig(
	config: ClusterConfig,
	fetchImpl: FetchFn = (input, init) => fetch(input, init),
	signal?: AbortSignal,
	request: { targetUrl?: string; forceRefresh?: boolean } = {},
): Promise<Record<string, string>> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};

	const strategy = effectiveAuthStrategy(config);
	if (config.userLogin) {
		headers.Authorization = await userLoginAuthorization({
			login: config.userLogin,
			targetUrl: request.targetUrl ?? config.baseUrl,
			forceRefresh: request.forceRefresh,
			fetch: fetchImpl,
			...(signal && { signal }),
		});
	} else if (strategy === "OAUTH") {
		if (!config.clientId || !config.clientSecret) {
			throw new Error(
				"Auth strategy OAUTH is selected but CAMUNDA_CLIENT_ID / CAMUNDA_CLIENT_SECRET are missing",
			);
		}
		const tokenUrl = config.oAuthUrl;
		if (!tokenUrl) {
			throw new Error(
				"OAuth credentials are configured but oAuthUrl is missing — cannot acquire token",
			);
		}
		const params: Record<string, string> = {
			grant_type: "client_credentials",
			client_id: config.clientId,
			client_secret: config.clientSecret,
		};
		if (config.audience) {
			params.audience = config.audience;
		}
		if (config.scope) {
			params.scope = config.scope;
		}
		// Never follow a redirect: a 307/308 would resend client_secret to
		// the redirected host.
		const tokenRes = await fetchImpl(tokenUrl, {
			method: "POST",
			redirect: "manual",
			...(signal && { signal }),
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(params),
		});
		if (
			tokenRes.type === "opaqueredirect" ||
			(tokenRes.status >= 300 && tokenRes.status < 400)
		) {
			throw new Error(
				`OAuth token request was redirected (${tokenRes.status || "redirect"}); c8ctl does not follow redirects for token requests. Use the final token URL (token URL: ${tokenUrl})`,
			);
		}
		if (!tokenRes.ok) {
			throw new Error(
				`OAuth token request failed: ${tokenRes.status} ${tokenRes.statusText} (token URL: ${tokenUrl})`,
			);
		}
		const tokenData: unknown = await tokenRes.json();
		if (isRecord(tokenData) && typeof tokenData.access_token === "string") {
			headers.Authorization = `Bearer ${tokenData.access_token}`;
		} else {
			throw new Error(
				"OAuth token response did not contain a valid access_token",
			);
		}
	} else if (strategy === "BASIC") {
		if (!config.username || !config.password) {
			throw new Error(
				"Auth strategy BASIC is selected but CAMUNDA_USERNAME / CAMUNDA_PASSWORD are missing",
			);
		}
		const encoded = Buffer.from(
			`${config.username}:${config.password}`,
		).toString("base64");
		headers.Authorization = `Basic ${encoded}`;
	}

	// Custom headers are applied last so a gateway-fronted profile can
	// override any header above (e.g. replacing Authorization with its own
	// gateway API key). Merged case-insensitively — HTTP header names are
	// case-insensitive, and `buildGatewayFetch`'s SDK-side equivalent uses
	// `Headers.set`, which already normalizes this way.
	if (config.headers) {
		mergeHeadersCaseInsensitive(headers, config.headers);
	}

	return headers;
}

/**
 * Set every entry from `overrides` on `target`, replacing any existing key
 * that differs only in case rather than adding a second, differently-cased
 * entry. `target` is a plain `Record<string, string>` (not a `Headers`
 * instance), since that's the contract `resolveAuthHeaders`/`rawPost*` use
 * for the one manual REST call that bypasses the SDK client. Delegates to
 * `setHeaderCaseInsensitive` (shared with `parseHeaderFlags`) for the
 * per-entry logic.
 */
function mergeHeadersCaseInsensitive(
	target: Record<string, string>,
	overrides: Record<string, string>,
): void {
	for (const [name, value] of Object.entries(overrides)) {
		setHeaderCaseInsensitive(target, name, value);
	}
}

/**
 * Whether requests for `profile` target the REST base URL exactly: either the
 * profile sets `exactBaseUrl`, or the environment sets
 * `CAMUNDA_REST_ADDRESS_EXACT`, which the SDK client inherits from
 * `process.env`. The environment value is parsed with the SDK's boolean
 * vocabulary so previews and manual requests agree with the client.
 */
export function restAddressExactForProfile(profile?: string): boolean {
	if (resolveClusterConfig(profile).exactBaseUrl === true) return true;
	// Only a connection from CAMUNDA_* env vars inherits them.
	if (!connectionFromEnv(profile)) return false;
	const raw = process.env.CAMUNDA_REST_ADDRESS_EXACT?.trim().toLowerCase();
	return raw !== undefined && ["true", "yes", "1", "on"].includes(raw);
}

/**
 * Mirror the SDK's own `/v2` auto-append rule (see `buildGatewayFetch` for
 * why there is no config flag to control this) for a manually-built REST
 * request. Returns `config.baseUrl` (trailing slashes stripped) untouched
 * when `exactBaseUrl` is set.
 *
 * Always returns a value with no trailing slash — including when
 * `config.baseUrl` already ends in `/v2/` — so the caller's
 * `${baseUrl}${endpoint}` concatenation never produces a double slash
 * (`endpoint` always starts with `/`).
 */
export function restBaseUrlForProfile(profile?: string): string {
	const config = resolveClusterConfig(profile);
	const stripped = trimTrailingSlashes(config.baseUrl.trim());
	if (restAddressExactForProfile(profile)) return stripped;
	return restBase(stripped);
}
