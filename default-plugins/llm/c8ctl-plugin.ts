/**
 * Get a Camunda-provided LLM key and configure local connector secrets.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord, renderCommandFailure } from "../../src/core/index.ts";
import type {
	PluginCommands,
	PluginCtx,
	PluginMetadata,
} from "../../src/framework/plugins/plugin-loader.ts";
import { openUrl } from "../../src/utils/command-local/open-helpers.ts";

const DEFAULT_SERVICE_URL = "http://localhost:4444";
const SERVICE_URL_ENV = "C8CTL_LLM_KEY_SERVICE_URL";
const DEFAULT_LOGIN_TIMEOUT_SECONDS = 300;
const MAX_LOGIN_TIMEOUT_SECONDS = 3600;
const SERVICE_PROBE_TIMEOUT_MS = 3_000;
const EXCHANGE_TIMEOUT_MS = 30_000;
const SECRET_NAMES = [
	"CAMUNDA_PROVIDED_LLM_API_KEY",
	"CAMUNDA_PROVIDED_LLM_API_ENDPOINT",
	"CAMUNDA_PROVIDED_LLM_DEFAULT_MODEL",
] as const;
type SecretName = (typeof SECRET_NAMES)[number];
type SecretValues = Record<SecretName, string>;
interface ExchangeResult {
	secrets: SecretValues;
	limitUsd?: number;
	status?: "created" | "reissued";
	githubLogin?: string;
	accountAgeDays?: number;
}

const HTML_ESCAPES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};

const CALLBACK_SUCCESS_TEMPLATE = readFileSync(
	new URL("./assets/callback-success.html", import.meta.url),
	"utf-8",
);
const CALLBACK_ERROR_PAGE = readFileSync(
	new URL("./assets/callback-error.html", import.meta.url),
	"utf-8",
);

const CALLBACK_SECURITY_HEADERS = {
	"Cache-Control": "no-store",
	"Content-Security-Policy":
		"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
};

const CLI_ENTRY = (() => {
	const dir = realpathSync(fileURLToPath(new URL(".", import.meta.url)));
	const candidates = [
		resolve(dir, "..", "..", "index.js"),
		resolve(dir, "..", "..", "src", "index.ts"),
	];
	return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
})();

export const metadata: PluginMetadata = {
	name: "llm",
	description: "Configure Camunda-provided LLM access for a local cluster",
	commands: {
		llm: {
			description:
				"Get a Camunda-provided LLM key and configure local connector secrets",
			helpDescription: `Sign in to the local LLM key service with GitHub, then store its API key, endpoint, and default model with c8ctl cluster secrets set.
The default service is ${DEFAULT_SERVICE_URL}. Set ${SERVICE_URL_ENV} or pass --service-url to use another service. The key is sent to c8run over stdin and is never printed.
The service must be running before sign-in. The command checks reachability before opening the login page and fails promptly if the service is unavailable.
The command waits up to 300 seconds for sign-in by default; use --timeout to change the wait time.`,
			subcommands: [
				{
					name: "setup",
					description:
						"Sign in and set the three Camunda-provided LLM connector secrets",
				},
			],
			examples: [
				{
					command: "c8ctl llm setup",
					description:
						"Sign in to the local service and configure connector secrets",
				},
				{
					command: "c8ctl llm setup --service-url https://llm.example.com",
					description: "Use a different LLM key service",
				},
				{
					command: "c8ctl llm setup --dry-run",
					description: "Preview the service and secret names without changes",
				},
			],
		},
	},
};

export const commands: PluginCommands = {
	llm: {
		flags: {
			"service-url": {
				type: "string",
				description: `LLM key-service origin (default ${DEFAULT_SERVICE_URL}; also ${SERVICE_URL_ENV})`,
			},
			timeout: {
				type: "string",
				description:
					"Seconds to wait for browser sign-in (default 300; maximum 3600)",
			},
		},
		handler: llmHandler,
	},
};

async function llmHandler(
	args: string[],
	flags: Record<string, unknown> | undefined,
	ctx?: PluginCtx,
): Promise<void> {
	if (!ctx) throw new Error("llm requires the plugin host context");

	try {
		if (args.length !== 1 || args[0] !== "setup") {
			throw new Error(
				"Usage: c8ctl llm setup [--service-url <origin>] [--timeout <seconds>] [--dry-run]",
			);
		}
		if (ctx.unrecognizedFlags?.length) {
			throw new Error(
				`Unknown flag${ctx.unrecognizedFlags.length === 1 ? "" : "s"} ${ctx.unrecognizedFlags.join(", ")} for 'llm setup'.`,
			);
		}
		if (ctx.suspiciousFlagValues?.length) {
			throw new Error(
				`"${ctx.suspiciousFlagValues[0]}" looks like a flag but was passed as a value. Fix the invocation before continuing.`,
			);
		}

		const serviceUrl = resolveServiceUrl(flags?.["service-url"]);
		const timeoutMs = resolveLoginTimeout(flags?.timeout);
		if (ctx.dryRun) {
			ctx.logger.json({
				dryRun: true,
				command: "llm setup",
				serviceUrl,
				secrets: [...SECRET_NAMES],
			});
			return;
		}

		await runLoginFlow({ serviceUrl, timeoutMs, ctx });
		const success = {
			status: "success",
			command: "llm setup",
			message: "Camunda-provided LLM connector secrets are set locally.",
			secrets: [...SECRET_NAMES],
		};
		if (ctx.outputMode === "json") ctx.logger.json(success);
		else ctx.logger.success(success.message);
	} catch (error) {
		renderCommandFailure(
			ctx.logger,
			"Failed to configure Camunda-provided LLM access",
			error,
			{ verbose: ctx.verbose },
		);
		process.exitCode = 1;
	}
}

function resolveServiceUrl(value: unknown): string {
	if (value !== undefined && typeof value !== "string") {
		throw new Error("--service-url must be a URL.");
	}
	const candidate =
		value ?? process.env[SERVICE_URL_ENV] ?? DEFAULT_SERVICE_URL;
	if (typeof candidate !== "string" || candidate.trim().length === 0) {
		throw new Error(
			`Set --service-url or ${SERVICE_URL_ENV} to a valid LLM key-service origin.`,
		);
	}

	let url: URL;
	try {
		url = new URL(candidate.trim());
	} catch {
		throw new Error(
			`Invalid LLM key-service URL. Use an HTTP(S) origin such as ${DEFAULT_SERVICE_URL}.`,
		);
	}
	if (
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		url.username.length > 0 ||
		url.password.length > 0 ||
		url.pathname !== "/" ||
		url.search.length > 0 ||
		url.hash.length > 0
	) {
		throw new Error(
			"LLM key-service URL must be an HTTP(S) origin without credentials, path, query, or fragment.",
		);
	}

	const hostname = url.hostname.toLowerCase();
	const isLoopback =
		hostname === "localhost" ||
		hostname === "127.0.0.1" ||
		hostname === "[::1]";
	if (url.protocol === "http:" && !isLoopback) {
		throw new Error("Use HTTPS for non-local LLM key services.");
	}
	return url.origin;
}

function resolveLoginTimeout(value: unknown): number {
	if (value === undefined) return DEFAULT_LOGIN_TIMEOUT_SECONDS * 1000;
	if (typeof value !== "string" || !/^\d+$/.test(value)) {
		throw new Error(
			`--timeout must be a whole number from 1 to ${MAX_LOGIN_TIMEOUT_SECONDS} seconds.`,
		);
	}
	const seconds = Number(value);
	if (
		!Number.isSafeInteger(seconds) ||
		seconds < 1 ||
		seconds > MAX_LOGIN_TIMEOUT_SECONDS
	) {
		throw new Error(
			`--timeout must be a whole number from 1 to ${MAX_LOGIN_TIMEOUT_SECONDS} seconds.`,
		);
	}
	return seconds * 1000;
}

async function runLoginFlow({
	serviceUrl,
	timeoutMs,
	ctx,
}: {
	serviceUrl: string;
	timeoutMs: number;
	ctx: PluginCtx;
}): Promise<void> {
	await checkServiceReachability(serviceUrl);
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const state = randomBytes(32).toString("hex");
	const server = createServer();
	const port = await listenLoopback(server);

	try {
		const loginUrl = new URL("/login", serviceUrl);
		loginUrl.search = new URLSearchParams({
			redirect_uri: `http://127.0.0.1:${port}/callback`,
			state,
			code_challenge: challenge,
		}).toString();
		const callback = waitForCallback({
			server,
			serviceUrl,
			state,
			verifier,
			timeoutMs,
		});
		ctx.logger.info(`Open this URL in your browser: ${loginUrl}`, {
			essential: true,
		});
		if (ctx.prompt.isInteractive()) openUrl(loginUrl.toString());
		ctx.logger.info(
			"Waiting for sign-in. Local connector secrets will not change until the exchange succeeds.",
			{ essential: true },
		);
		await callback;
	} finally {
		await closeLoopback(server);
	}
}

async function checkServiceReachability(serviceUrl: string): Promise<void> {
	let response: Response;
	try {
		response = await fetch(serviceUrl, {
			method: "HEAD",
			redirect: "manual",
			signal: AbortSignal.timeout(SERVICE_PROBE_TIMEOUT_MS),
		});
	} catch {
		throw new Error(
			`Could not reach the LLM key service at ${serviceUrl}. Start it before running c8ctl llm setup, or set --service-url or ${SERVICE_URL_ENV} to a running service.`,
		);
	}
	if (response.status >= 500) {
		throw new Error(
			`The LLM key service at ${serviceUrl} returned HTTP ${response.status}. Check the service before running c8ctl llm setup.`,
		);
	}
}

function listenLoopback(server: Server): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const onError = (error: Error) => {
			server.off("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			server.off("error", onError);
			const address = server.address();
			if (!address || typeof address === "string") {
				reject(new Error("Could not open a loopback callback port."));
				return;
			}
			resolvePort(address.port);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(0, "127.0.0.1");
	});
}

function closeLoopback(server: Server): Promise<void> {
	if (!server.listening) return Promise.resolve();
	return new Promise((resolveClose, reject) => {
		server.close((error) => {
			if (error) reject(error);
			else resolveClose();
		});
		// Stop accepting first, then release sockets stalled before a full request.
		server.closeAllConnections();
	});
}

function waitForCallback({
	server,
	serviceUrl,
	state,
	verifier,
	timeoutMs,
}: {
	server: Server;
	serviceUrl: string;
	state: string;
	verifier: string;
	timeoutMs: number;
}): Promise<void> {
	return new Promise((resolveFlow, rejectFlow) => {
		let settled = false;
		let callbackClaimed = false;
		let timeout: ReturnType<typeof setTimeout> | undefined;

		const cleanup = () => {
			if (timeout) clearTimeout(timeout);
			server.off("request", onRequest);
			server.off("error", onServerError);
		};
		const finishWithError = (error: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			rejectFlow(error);
		};
		const finishSuccessfully = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolveFlow();
		};
		const onServerError = (error: Error) => {
			finishWithError(
				new Error(`The loopback callback server failed: ${error.message}`),
			);
		};
		const onRequest = (request: IncomingMessage, response: ServerResponse) => {
			void handleCallback(request, response).catch(async (error: unknown) => {
				let message =
					error instanceof Error ? error.message : "Unknown callback failure.";
				if (!response.headersSent) {
					try {
						await sendCallbackPage(response, CALLBACK_ERROR_PAGE);
					} catch (pageError) {
						const pageMessage =
							pageError instanceof Error
								? pageError.message
								: "Unknown callback page failure.";
						message = `${message} Callback page failed: ${pageMessage}`;
					}
				}
				finishWithError(new Error(message));
			});
		};
		const handleCallback = async (
			request: IncomingMessage,
			response: ServerResponse,
		): Promise<void> => {
			const callbackUrl = new URL(request.url ?? "/", "http://127.0.0.1");
			if (callbackUrl.pathname !== "/callback") {
				response.writeHead(404, { "Cache-Control": "no-store" }).end();
				return;
			}
			if (request.method !== "GET") {
				response
					.writeHead(405, {
						Allow: "GET",
						"Cache-Control": "no-store",
					})
					.end();
				return;
			}
			if (callbackUrl.searchParams.get("state") !== state) {
				response.writeHead(400, { "Cache-Control": "no-store" }).end();
				return;
			}
			if (callbackClaimed) {
				response.writeHead(409, { "Cache-Control": "no-store" }).end();
				return;
			}
			callbackClaimed = true;
			const code = callbackUrl.searchParams.get("code");
			if (callbackUrl.searchParams.has("error") || !code) {
				await sendCallbackPage(response, CALLBACK_ERROR_PAGE);
				finishWithError(
					new Error(
						"Sign-in was cancelled or expired. No local connector secrets were changed.",
					),
				);
				return;
			}

			if (timeout) {
				clearTimeout(timeout);
				timeout = undefined;
			}
			try {
				const exchange = await exchangeCode({ serviceUrl, code, verifier });
				if (settled) return;
				await setLocalSecrets(exchange.secrets);
				if (settled) return;
				// Secret configuration has succeeded; losing the browser page cannot undo it.
				if (!response.destroyed) {
					try {
						await sendCallbackPage(
							response,
							renderCallbackSuccessPage(exchange),
						);
					} catch (error) {
						if (!response.destroyed) throw error;
					}
				}
				finishSuccessfully();
			} catch (error) {
				let message =
					error instanceof Error
						? error.message
						: "Unknown key exchange error.";
				if (!response.headersSent) {
					try {
						await sendCallbackPage(response, CALLBACK_ERROR_PAGE);
					} catch (pageError) {
						const pageMessage =
							pageError instanceof Error
								? pageError.message
								: "Unknown callback page failure.";
						message = `${message} Callback page failed: ${pageMessage}`;
					}
				}
				finishWithError(new Error(message));
			}
		};

		server.on("request", onRequest);
		server.once("error", onServerError);
		timeout = setTimeout(
			() =>
				finishWithError(
					new Error(
						"Timed out waiting for browser sign-in. No local connector secrets were changed.",
					),
				),
			timeoutMs,
		);
	});
}

function sendCallbackPage(
	response: ServerResponse,
	html: string,
): Promise<void> {
	return new Promise((resolvePage, rejectPage) => {
		if (response.destroyed) {
			rejectPage(
				new Error("The callback connection closed before its page was sent."),
			);
			return;
		}
		const cleanup = () => {
			response.off("close", onClose);
			response.off("error", onError);
		};
		const onClose = () => {
			cleanup();
			if (response.writableFinished) resolvePage();
			else
				rejectPage(
					new Error("The callback connection closed before its page was sent."),
				);
		};
		const onError = (error: Error) => {
			cleanup();
			rejectPage(error);
		};
		response.once("close", onClose);
		response.once("error", onError);
		response.writeHead(200, {
			...CALLBACK_SECURITY_HEADERS,
			Connection: "close",
			"Content-Type": "text/html; charset=utf-8",
		});
		response.end(html);
	});
}

async function exchangeCode({
	serviceUrl,
	code,
	verifier,
}: {
	serviceUrl: string;
	code: string;
	verifier: string;
}): Promise<ExchangeResult> {
	let response: Response;
	try {
		response = await fetch(new URL("/api/exchange", serviceUrl), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code, code_verifier: verifier }),
			redirect: "error",
			signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
		});
	} catch {
		throw new Error(
			"Could not exchange the sign-in code with the LLM key service. No local connector secrets were changed.",
		);
	}
	if (!response.ok) {
		throw new Error(
			`The LLM key service rejected the sign-in code (HTTP ${response.status}). No local connector secrets were changed.`,
		);
	}

	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		throw new Error(
			"The LLM key service returned an invalid response. No local connector secrets were changed.",
		);
	}
	if (!isRecord(payload) || !isRecord(payload.secrets)) {
		throw new Error(
			"The LLM key service response did not contain connector secrets. No local connector secrets were changed.",
		);
	}

	const secrets: SecretValues = {
		CAMUNDA_PROVIDED_LLM_API_KEY: readSecret(
			payload.secrets,
			"CAMUNDA_PROVIDED_LLM_API_KEY",
		),
		CAMUNDA_PROVIDED_LLM_API_ENDPOINT: readSecret(
			payload.secrets,
			"CAMUNDA_PROVIDED_LLM_API_ENDPOINT",
		),
		CAMUNDA_PROVIDED_LLM_DEFAULT_MODEL: readSecret(
			payload.secrets,
			"CAMUNDA_PROVIDED_LLM_DEFAULT_MODEL",
		),
	};

	const result: ExchangeResult = { secrets };
	if (
		typeof payload.limitUsd === "number" &&
		Number.isFinite(payload.limitUsd) &&
		payload.limitUsd >= 0
	) {
		result.limitUsd = payload.limitUsd;
	}
	if (payload.status === "created" || payload.status === "reissued") {
		result.status = payload.status;
	}
	if (
		typeof payload.githubLogin === "string" &&
		payload.githubLogin.trim().length > 0
	) {
		result.githubLogin = payload.githubLogin.trim();
	}
	if (
		typeof payload.accountAgeDays === "number" &&
		Number.isSafeInteger(payload.accountAgeDays) &&
		payload.accountAgeDays >= 0
	) {
		result.accountAgeDays = payload.accountAgeDays;
	}
	return result;
}

function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(character) => HTML_ESCAPES[character] ?? character,
	);
}

function renderCallbackSuccessPage(exchange: ExchangeResult): string {
	const githubHandle = exchange.githubLogin ? `@${exchange.githubLogin}` : "";
	const accountAge =
		exchange.accountAgeDays !== undefined
			? `GitHub account: ${exchange.accountAgeDays} day${exchange.accountAgeDays === 1 ? "" : "s"} old`
			: "";
	const statusMessage =
		exchange.limitUsd !== undefined
			? `Your key is ready, with $${exchange.limitUsd.toFixed(2)} of credit left.`
			: "Your key is ready.";
	const reissueNote =
		exchange.status === "reissued"
			? "Your old key is disabled, and its remaining credit moved to this key."
			: "";
	const replacements: Record<string, string> = {
		GITHUB_HANDLE: githubHandle,
		ACCOUNT_AGE: accountAge,
		STATUS_MESSAGE: statusMessage,
		REISSUE_NOTE: reissueNote,
	};
	return CALLBACK_SUCCESS_TEMPLATE.replace(
		/\{\{([A-Z_]+)\}\}/g,
		(placeholder, name: string) => {
			if (!Object.hasOwn(replacements, name)) return placeholder;
			return escapeHtml(replacements[name]);
		},
	);
}

function readSecret(
	secrets: Record<string, unknown>,
	name: SecretName,
): string {
	const value = secrets[name];
	if (
		typeof value !== "string" ||
		value.trim().length === 0 ||
		value.includes("\u0000") ||
		value.includes("\r") ||
		value.includes("\n")
	) {
		throw new Error(
			`The LLM key service returned an invalid value for ${name}. No local connector secrets were changed.`,
		);
	}
	return value;
}

async function setLocalSecrets(secrets: SecretValues): Promise<void> {
	for (const name of SECRET_NAMES) {
		try {
			await setLocalSecret(name, secrets[name]);
		} catch (error) {
			const detail =
				error instanceof Error ? error.message : "Unknown failure.";
			throw new Error(
				`${detail} Check that local c8run is available and supports secrets. Earlier connector secrets may already have been updated; rerun "c8ctl llm setup" after fixing the local cluster.`,
			);
		}
	}
}

function setLocalSecret(name: SecretName, value: string): Promise<void> {
	return new Promise((resolveSet, rejectSet) => {
		const child = spawn(
			process.execPath,
			[
				...process.execArgv,
				CLI_ENTRY,
				"--quiet",
				"cluster",
				"secrets",
				"set",
				name,
				"--stdin",
			],
			{
				stdio: ["pipe", "ignore", "ignore"],
				env: { ...process.env, C8CTL_OUTPUT_MODE: "text" },
			},
		);
		child.on("error", (error) => {
			rejectSet(
				new Error(
					`Could not start "c8ctl cluster secrets set ${name}": ${error.message}`,
				),
			);
		});
		child.on("close", (code) => {
			if (code === 0) {
				resolveSet();
				return;
			}
			const exitStatus =
				code === null ? "was terminated" : `failed with exit code ${code}`;
			rejectSet(
				new Error(`"c8ctl cluster secrets set ${name}" ${exitStatus}.`),
			);
		});
		if (!child.stdin) {
			child.kill("SIGKILL");
			rejectSet(
				new Error(`Could not send ${name} to the local secrets store.`),
			);
			return;
		}
		child.stdin.on("error", () => {
			rejectSet(
				new Error(`Could not send ${name} to the local secrets store.`),
			);
		});
		child.stdin.end(`${value}\n`);
	});
}
