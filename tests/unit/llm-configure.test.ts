/**
 * CLI behaviour for `c8ctl llm configure`: safe dry-run/help/completion output,
 * the PKCE handoff, and cancellation/error paths that must not write secrets.
 */

import assert from "node:assert";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { connect as connectSocket, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { isRecord } from "../../src/core/index.ts";
import { c8, c8WithEnv } from "../utils/cli.ts";

const CLI = resolve(import.meta.dirname, "../../src/index.ts");
const STRIP_DIAGNOSTICS = pathToFileURL(
	resolve(import.meta.dirname, "../utils/ts-strip-diagnostics.ts"),
).href;
const SECRET_STORE_STUB = pathToFileURL(
	resolve(import.meta.dirname, "../utils/llm-secret-store-stub.mjs"),
).href;
const LOGIN_URL_LABEL = "Open this URL in your browser: ";

const SECRET_VALUES = {
	CAMUNDA_PROVIDED_LLM_API_KEY: "sk-local-test-secret",
	CAMUNDA_PROVIDED_LLM_API_ENDPOINT: "https://openrouter.example/api/v1",
	CAMUNDA_PROVIDED_LLM_DEFAULT_MODEL: "anthropic/claude-sonnet-5",
};

interface CallbackResponse {
	status: number;
	body: string;
	contentSecurityPolicy: string | null;
}

interface CliResult {
	status: number | null;
	stdout: string;
	stderr: string;
	loginUrl?: URL;
	callbackResponse?: CallbackResponse;
}

interface FakeService {
	url: string;
	exchanges: unknown[];
	close: () => Promise<void>;
}

function createLoginUrlObserver(
	onLoginUrl?: (url: URL) => void,
): (chunk: string, stream: "stdout" | "stderr") => void {
	const pendingOutput: Record<"stdout" | "stderr", string> = {
		stdout: "",
		stderr: "",
	};
	let observedLoginUrl = false;
	return (chunk, stream) => {
		const records = `${pendingOutput[stream]}${chunk}`.split("\n");
		pendingOutput[stream] = records.pop() ?? "";
		if (!onLoginUrl || observedLoginUrl) return;
		for (const record of records) {
			const line = record.endsWith("\r") ? record.slice(0, -1) : record;
			const labelIndex = line.indexOf(LOGIN_URL_LABEL);
			if (labelIndex < 0) continue;
			const urlText = line.slice(labelIndex + LOGIN_URL_LABEL.length);
			const match = /https?:\/\/[^\s"'\\]+/.exec(urlText);
			if (!match) continue;
			observedLoginUrl = true;
			onLoginUrl(new URL(match[0]));
			return;
		}
	};
}

function listen(server: Server): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const onError = (error: Error) => {
			server.off("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			server.off("error", onError);
			const address = server.address();
			if (!address || typeof address === "string") {
				reject(
					new Error("The fake LLM service did not receive a TCP address."),
				);
				return;
			}
			resolvePort(address.port);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(0, "127.0.0.1");
	});
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolveClose, reject) => {
		server.close((error) => {
			if (error) reject(error);
			else resolveClose();
		});
	});
}

async function startFakeService({
	status = 200,
	payload = {
		keyName: "c8-local-test",
		status: "created",
		githubLogin: "octocat",
		accountAgeDays: 42,
		limitUsd: 3.25,
		secrets: SECRET_VALUES,
	},
	redirectTo,
	beforeRespond,
}: {
	status?: number;
	payload?: unknown;
	redirectTo?: string;
	beforeRespond?: () => Promise<void>;
} = {}): Promise<FakeService> {
	const exchanges: unknown[] = [];
	const server = createServer((request, response) => {
		if (request.method !== "POST" || request.url !== "/api/exchange") {
			response.writeHead(404).end();
			return;
		}
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			body += chunk;
		});
		request.on("end", async () => {
			const parsed: unknown = JSON.parse(body);
			exchanges.push(parsed);
			await beforeRespond?.();
			response.writeHead(status, {
				"Cache-Control": "no-store",
				"Content-Type": "application/json",
				...(redirectTo ? { Location: redirectTo } : {}),
			});
			response.end(JSON.stringify(payload));
		});
	});
	const port = await listen(server);
	return {
		url: `http://127.0.0.1:${port}`,
		exchanges,
		close: () => closeServer(server),
	};
}

function callbackUrl(loginUrl: URL, parameters: Record<string, string>): URL {
	const redirectUri = loginUrl.searchParams.get("redirect_uri");
	const state = loginUrl.searchParams.get("state");
	if (!redirectUri || !state) {
		throw new Error("The login URL did not include a callback URI and state.");
	}
	const callback = new URL(redirectUri);
	callback.searchParams.set("state", state);
	for (const [name, value] of Object.entries(parameters)) {
		callback.searchParams.set(name, value);
	}
	return callback;
}

async function requestCallback(
	loginUrl: URL,
	parameters: Record<string, string>,
): Promise<CallbackResponse> {
	const response = await fetch(callbackUrl(loginUrl, parameters));
	return {
		status: response.status,
		body: await response.text(),
		contentSecurityPolicy: response.headers.get("content-security-policy"),
	};
}

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function installFakeC8Run(cacheDir: string): void {
	const installDir = join(cacheDir, "c8run-8.10.0");
	mkdirSync(installDir, { recursive: true });
	writeFileSync(
		join(installDir, process.platform === "win32" ? "c8run.exe" : "c8run"),
		"",
	);
}

async function runLlmSetup({
	args = [],
	env,
	onLoginUrl,
	safetyTimeoutMs = 60_000,
}: {
	args?: string[];
	env: Record<string, string>;
	onLoginUrl?: (
		url: URL,
		signal: AbortSignal,
	) => Promise<CallbackResponse | undefined>;
	safetyTimeoutMs?: number;
}): Promise<CliResult> {
	const dataDir = makeTempDir("c8ctl-llm-test-");
	const childEnv: NodeJS.ProcessEnv = {
		...process.env,
		CAMUNDA_BASE_URL: "http://test-cluster/v2",
		C8CTL_DATA_DIR: dataDir,
		C8CTL_OUTPUT_MODE: "json",
		HOME: dataDir,
		...env,
	};
	delete childEnv.DEBUG;
	delete childEnv.C8CTL_DEBUG;
	delete childEnv.NODE_DEBUG;
	delete childEnv.NODE_OPTIONS;

	try {
		return await new Promise((resolveResult, rejectResult) => {
			const child = spawn(
				process.execPath,
				[
					"--experimental-strip-types",
					"--import",
					STRIP_DIAGNOSTICS,
					"--import",
					SECRET_STORE_STUB,
					CLI,
					"llm",
					"configure",
					...args,
					"--json",
				],
				{
					env: childEnv,
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			let stdout = "";
			let stderr = "";
			let loginUrl: URL | undefined;
			let callbackResponse: CallbackResponse | undefined;
			let callbackFailed = false;
			let callbackError: unknown;
			let callbackPromise: Promise<CallbackResponse | undefined> | undefined;
			let expireCallbackDeadline = () => {};
			const callbackDeadline = new Promise<{ kind: "deadline" }>((resolve) => {
				expireCallbackDeadline = () => resolve({ kind: "deadline" });
			});
			const callbackController = new AbortController();

			const observe = createLoginUrlObserver(
				onLoginUrl
					? (parsedLoginUrl) => {
							if (loginUrl) return;
							loginUrl = parsedLoginUrl;
							callbackPromise = Promise.resolve()
								.then(() =>
									onLoginUrl(parsedLoginUrl, callbackController.signal),
								)
								.catch((error: unknown) => {
									callbackFailed = true;
									callbackError = error;
									child.kill("SIGKILL");
									return undefined;
								});
						}
					: undefined,
			);

			const capture = (chunk: string, stream: "stdout" | "stderr") => {
				if (stream === "stdout") stdout += chunk;
				else stderr += chunk;
				observe(chunk, stream);
			};

			child.stdout.setEncoding("utf-8");
			child.stderr.setEncoding("utf-8");
			child.stdout.on("data", (chunk: string) => capture(chunk, "stdout"));
			child.stderr.on("data", (chunk: string) => capture(chunk, "stderr"));

			// Safety net for the child and callback; tests assert the CLI's own timeout separately.
			const safetyTimer = setTimeout(() => {
				expireCallbackDeadline();
				callbackController.abort();
				child.kill("SIGKILL");
			}, safetyTimeoutMs);
			child.on("error", rejectResult);
			child.on("close", (status) => {
				void (async () => {
					try {
						if (callbackPromise) {
							const outcome = await Promise.race([
								callbackPromise.then((response) => ({
									kind: "completed" as const,
									response,
								})),
								callbackDeadline,
							]);
							if (outcome.kind === "deadline") {
								rejectResult(
									new Error(
										"The login URL callback did not finish before the helper safety deadline.",
									),
								);
								return;
							}
							callbackResponse = outcome.response;
						}
						if (callbackFailed) {
							rejectResult(callbackError);
							return;
						}
						resolveResult({
							status,
							stdout,
							stderr,
							...(loginUrl ? { loginUrl } : {}),
							...(callbackResponse ? { callbackResponse } : {}),
						});
					} catch (error) {
						rejectResult(error);
					} finally {
						clearTimeout(safetyTimer);
					}
				})();
			});
		});
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

describe("login URL output observer", () => {
	const loginUrlText =
		"https://llm.example.com/login?redirect_uri=http%3A%2F%2F127.0.0.1%3A1234%2Fcallback&state=state&code_challenge=challenge";
	const splitIndex = loginUrlText.indexOf("&code_challenge=");

	test("waits for the complete newline-terminated login URL record", () => {
		const observed: URL[] = [];
		const observe = createLoginUrlObserver((url) => observed.push(url));

		observe(`${LOGIN_URL_LABEL}${loginUrlText.slice(0, splitIndex)}`, "stdout");
		assert.strictEqual(observed.length, 0);

		observe(`${loginUrlText.slice(splitIndex)}\r\n`, "stdout");
		assert.deepStrictEqual(
			observed.map((url) => url.href),
			[loginUrlText],
		);
	});

	test("does not join partial records from stdout and stderr", () => {
		const observed: URL[] = [];
		const observe = createLoginUrlObserver((url) => observed.push(url));

		observe(`${LOGIN_URL_LABEL}${loginUrlText.slice(0, splitIndex)}`, "stdout");
		observe(`${loginUrlText.slice(splitIndex)}\n`, "stderr");

		assert.strictEqual(observed.length, 0);
	});
});

describe("c8ctl llm configure", () => {
	test("dry-run previews the service and secret names without connecting", async () => {
		const result = await c8WithEnv(
			{ C8CTL_LLM_KEY_SERVICE_URL: "http://127.0.0.1:1" },
			"llm",
			"configure",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const output: unknown = JSON.parse(result.stdout);
		assert.ok(isRecord(output));
		assert.strictEqual(output.dryRun, true);
		assert.strictEqual(output.command, "llm configure");
		assert.strictEqual(output.serviceUrl, "http://127.0.0.1:1");
		assert.deepStrictEqual(output.secrets, Object.keys(SECRET_VALUES));
	});

	test("fails before sign-in when the key service is unreachable", async () => {
		const result = await runLlmSetup({
			args: ["--timeout", "1"],
			env: { C8CTL_LLM_KEY_SERVICE_URL: "http://127.0.0.1:1" },
			safetyTimeoutMs: 5_000,
		});
		const output = `${result.stdout}\n${result.stderr}`;

		assert.strictEqual(result.status, 1, output);
		assert.match(output, /Could not reach the LLM key service/);
		assert.match(output, /Start it before running c8ctl llm configure/);
		assert.strictEqual(result.loginUrl, undefined);
		assert.doesNotMatch(output, /Waiting for sign-in/);
	});

	test("bounds a stalled key-service availability check", async () => {
		const server = createServer(() => {});
		const port = await listen(server);
		try {
			const result = await runLlmSetup({
				args: ["--timeout", "1"],
				env: {
					C8CTL_LLM_KEY_SERVICE_URL: `http://127.0.0.1:${port}`,
				},
				safetyTimeoutMs: 10_000,
			});
			const output = `${result.stdout}\n${result.stderr}`;

			assert.strictEqual(result.status, 1, output);
			assert.match(output, /Could not reach the LLM key service/);
			assert.strictEqual(result.loginUrl, undefined);
		} finally {
			server.closeAllConnections();
			await closeServer(server);
		}
	});

	test("fails before sign-in when the key service responds with a server error", async () => {
		const server = createServer((_request, response) => {
			response.writeHead(503).end();
		});
		const port = await listen(server);
		try {
			const result = await runLlmSetup({
				args: ["--timeout", "1"],
				env: {
					C8CTL_LLM_KEY_SERVICE_URL: `http://127.0.0.1:${port}`,
				},
				safetyTimeoutMs: 5_000,
			});
			const output = `${result.stdout}\n${result.stderr}`;

			assert.strictEqual(result.status, 1, output);
			assert.match(output, /LLM key service.*HTTP 503/);
			assert.strictEqual(result.loginUrl, undefined);
		} finally {
			server.closeAllConnections();
			await closeServer(server);
		}
	});

	test("help and shell completion describe the configure subcommand", async () => {
		const help = await c8WithEnv({ C8CTL_OUTPUT_MODE: "text" }, "help", "llm");
		assert.strictEqual(help.status, 0, `stderr: ${help.stderr}`);
		assert.match(help.stdout, /configure/);
		assert.match(help.stdout, /--service-url/);
		assert.match(help.stdout, /--timeout/);
		assert.match(help.stdout, /service must be running/i);
		assert.match(help.stdout, /checks reachability/i);

		const completion = await c8("completion", "bash");
		assert.strictEqual(completion.status, 0, `stderr: ${completion.stderr}`);
		assert.match(completion.stdout, /llm/);
		assert.match(completion.stdout, /configure/);
		assert.match(completion.stdout, /service-url/);
	});

	test("redeems the PKCE code, sets secrets through stdin, and never prints their values", async () => {
		const service = await startFakeService();
		const tempDir = makeTempDir("c8ctl-llm-success-");
		const cacheDir = join(tempDir, "c8run-cache");
		const captureFile = join(tempDir, "secrets.jsonl");
		installFakeC8Run(cacheDir);
		try {
			const result = await runLlmSetup({
				args: ["--service-url", service.url],
				env: {
					C8CTL_LLM_KEY_SERVICE_URL: "http://127.0.0.1:1",
					C8CTL_LLM_SECRET_CAPTURE_FILE: captureFile,
					C8RUN_CACHE_DIR: cacheDir,
				},
				onLoginUrl: async (loginUrl) =>
					requestCallback(loginUrl, { code: "one-time-test-code" }),
			});

			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.ok(result.loginUrl);
			assert.strictEqual(
				result.loginUrl.searchParams.has("code_verifier"),
				false,
			);
			assert.ok(result.callbackResponse);
			assert.strictEqual(result.callbackResponse.status, 200);
			assert.match(result.callbackResponse.body, /aria-label="Camunda"/);
			assert.match(result.callbackResponse.body, /Key received/);
			assert.match(result.callbackResponse.body, /Signed in as @octocat\./);
			// Account age is anti-abuse metadata, not profile chrome.
			assert.doesNotMatch(result.callbackResponse.body, /\d+ days? old/);
			assert.match(
				result.callbackResponse.body,
				/Your key is ready, with \$3\.25 of credit left\./,
			);
			assert.match(
				result.callbackResponse.body,
				/c8ctl has set up the connector secrets on your local cluster automatically\./,
			);
			assert.match(result.callbackResponse.body, /Build your first AI agent/);
			assert.match(
				result.callbackResponse.body,
				/You can close this tab and go back to the terminal\./,
			);
			assert.doesNotMatch(result.callbackResponse.body, /\{\{[A-Z_]+\}\}/);
			assert.doesNotMatch(
				result.callbackResponse.body,
				/Your old key is disabled/,
			);
			for (const [name, value] of Object.entries(SECRET_VALUES)) {
				assert.ok(!result.callbackResponse.body.includes(name));
				assert.ok(!result.callbackResponse.body.includes(value));
			}
			assert.ok(!`${result.stdout}\n${result.stderr}`.includes("3.25"));
			assert.ok(
				result.callbackResponse.contentSecurityPolicy?.includes(
					"frame-ancestors 'none'",
				),
			);
			assert.strictEqual(service.exchanges.length, 1);
			const exchange = service.exchanges[0];
			assert.ok(isRecord(exchange));
			assert.strictEqual(exchange.code, "one-time-test-code");
			if (typeof exchange.code_verifier !== "string") {
				throw new Error("The exchange did not include a PKCE verifier.");
			}
			const expectedChallenge = createHash("sha256")
				.update(exchange.code_verifier)
				.digest("base64url");
			assert.strictEqual(
				result.loginUrl.searchParams.get("code_challenge"),
				expectedChallenge,
			);
			assert.strictEqual(
				result.loginUrl.searchParams
					.get("redirect_uri")
					?.startsWith("http://127.0.0.1:"),
				true,
			);

			const output: unknown = JSON.parse(result.stdout);
			assert.ok(isRecord(output));
			assert.strictEqual(output.status, "success");
			assert.deepStrictEqual(output.secrets, Object.keys(SECRET_VALUES));
			for (const value of Object.values(SECRET_VALUES)) {
				assert.ok(!`${result.stdout}\n${result.stderr}`.includes(value));
			}

			const records: unknown[] = readFileSync(captureFile, "utf-8")
				.trim()
				.split("\n")
				.map((line): unknown => JSON.parse(line));
			assert.deepStrictEqual(
				records,
				Object.entries(SECRET_VALUES).map(([name, value]) => ({ name, value })),
			);
		} finally {
			await service.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("ignores callback requests with mismatched state until a valid callback arrives", async () => {
		const service = await startFakeService();
		const tempDir = makeTempDir("c8ctl-llm-invalid-state-");
		const cacheDir = join(tempDir, "c8run-cache");
		const captureFile = join(tempDir, "secrets.jsonl");
		installFakeC8Run(cacheDir);
		let invalidResponse: CallbackResponse | undefined;
		try {
			const result = await runLlmSetup({
				args: ["--service-url", service.url],
				env: {
					C8CTL_LLM_SECRET_CAPTURE_FILE: captureFile,
					C8RUN_CACHE_DIR: cacheDir,
				},
				onLoginUrl: async (loginUrl) => {
					invalidResponse = await requestCallback(loginUrl, {
						state: "unrelated-request",
						code: "untrusted-code",
					});
					return requestCallback(loginUrl, { code: "legitimate-code" });
				},
			});

			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.strictEqual(invalidResponse?.status, 400);
			assert.strictEqual(service.exchanges.length, 1);
			const exchange = service.exchanges[0];
			assert.ok(isRecord(exchange));
			assert.strictEqual(exchange.code, "legitimate-code");
		} finally {
			await service.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("reports success when the browser disconnects during token exchange", async () => {
		let markExchangeStarted = () => {};
		const exchangeStarted = new Promise<void>((resolve) => {
			markExchangeStarted = resolve;
		});
		let releaseExchange = () => {};
		const exchangeResponse = new Promise<void>((resolve) => {
			releaseExchange = resolve;
		});
		const service = await startFakeService({
			beforeRespond: async () => {
				markExchangeStarted();
				await exchangeResponse;
			},
		});
		const tempDir = makeTempDir("c8ctl-llm-disconnect-");
		const cacheDir = join(tempDir, "c8run-cache");
		const captureFile = join(tempDir, "secrets.jsonl");
		installFakeC8Run(cacheDir);
		try {
			const result = await runLlmSetup({
				args: ["--service-url", service.url],
				env: {
					C8CTL_LLM_SECRET_CAPTURE_FILE: captureFile,
					C8RUN_CACHE_DIR: cacheDir,
				},
				safetyTimeoutMs: 5_000,
				onLoginUrl: async (loginUrl, signal) => {
					const controller = new AbortController();
					const callbackRequest = fetch(
						callbackUrl(loginUrl, { code: "disconnect-test-code" }),
						{ signal: controller.signal },
					).catch((error: unknown) => {
						if (!controller.signal.aborted) throw error;
						return undefined;
					});
					let removeAbortListener = () => {};
					const callbackAborted = new Promise<boolean>((resolve) => {
						const onAbort = () => resolve(false);
						removeAbortListener = () =>
							signal.removeEventListener("abort", onAbort);
						if (signal.aborted) onAbort();
						else signal.addEventListener("abort", onAbort, { once: true });
					});
					const exchangeReady = await Promise.race([
						exchangeStarted.then(() => true),
						callbackAborted,
					]);
					removeAbortListener();
					if (!exchangeReady) {
						controller.abort();
						await callbackRequest;
						return undefined;
					}
					controller.abort();
					await callbackRequest;
					releaseExchange();
					return undefined;
				},
			});

			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.strictEqual(result.callbackResponse, undefined);
			assert.strictEqual(service.exchanges.length, 1);
			const output: unknown = JSON.parse(result.stdout);
			assert.ok(isRecord(output));
			assert.strictEqual(output.status, "success");
			const records: unknown[] = readFileSync(captureFile, "utf-8")
				.trim()
				.split("\n")
				.map((line): unknown => JSON.parse(line));
			assert.deepStrictEqual(
				records,
				Object.entries(SECRET_VALUES).map(([name, value]) => ({ name, value })),
			);
			for (const value of Object.values(SECRET_VALUES)) {
				assert.ok(!`${result.stdout}\n${result.stderr}`.includes(value));
			}
		} finally {
			releaseExchange();
			await service.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("browser cancellation leaves existing secrets unchanged", async () => {
		const service = await startFakeService();
		const tempDir = makeTempDir("c8ctl-llm-cancel-");
		const cacheDir = join(tempDir, "c8run-cache");
		const captureFile = join(tempDir, "secrets.jsonl");
		const previousState = "existing secret state";
		installFakeC8Run(cacheDir);
		writeFileSync(captureFile, previousState);
		try {
			const result = await runLlmSetup({
				env: {
					C8CTL_LLM_KEY_SERVICE_URL: service.url,
					C8CTL_LLM_SECRET_CAPTURE_FILE: captureFile,
					C8RUN_CACHE_DIR: cacheDir,
				},
				onLoginUrl: async (loginUrl) =>
					requestCallback(loginUrl, { error: "access_denied" }),
			});
			assert.notStrictEqual(result.status, 0);
			assert.ok(result.callbackResponse);
			assert.match(result.callbackResponse.body, /Key handoff failed</);
			assert.strictEqual(service.exchanges.length, 0);
			assert.strictEqual(readFileSync(captureFile, "utf-8"), previousState);
		} finally {
			await service.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("sign-in timeout leaves existing secrets unchanged", async () => {
		const service = await startFakeService();
		const tempDir = makeTempDir("c8ctl-llm-timeout-");
		const cacheDir = join(tempDir, "c8run-cache");
		const captureFile = join(tempDir, "secrets.jsonl");
		const previousState = "existing secret state";
		installFakeC8Run(cacheDir);
		writeFileSync(captureFile, previousState);
		try {
			const result = await runLlmSetup({
				args: ["--timeout", "1"],
				env: {
					C8CTL_LLM_KEY_SERVICE_URL: service.url,
					C8CTL_LLM_SECRET_CAPTURE_FILE: captureFile,
					C8RUN_CACHE_DIR: cacheDir,
				},
				onLoginUrl: async () => undefined,
			});
			assert.notStrictEqual(result.status, 0);
			assert.match(`${result.stdout}\n${result.stderr}`, /timed out/i);
			assert.strictEqual(service.exchanges.length, 0);
			assert.strictEqual(readFileSync(captureFile, "utf-8"), previousState);
		} finally {
			await service.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("bounds a stalled login URL callback by the helper safety deadline", async () => {
		const service = await startFakeService();
		const tempDir = makeTempDir("c8ctl-llm-callback-deadline-");
		const cacheDir = join(tempDir, "c8run-cache");
		const captureFile = join(tempDir, "secrets.jsonl");
		installFakeC8Run(cacheDir);
		let releaseCallback = () => {};
		const callbackGate = new Promise<void>((resolve) => {
			releaseCallback = resolve;
		});
		let callbackResponse: CallbackResponse | undefined;
		const callbackReleaseTimer = setTimeout(releaseCallback, 6_000);
		try {
			await assert.rejects(
				runLlmSetup({
					env: {
						C8CTL_LLM_KEY_SERVICE_URL: service.url,
						C8CTL_LLM_SECRET_CAPTURE_FILE: captureFile,
						C8RUN_CACHE_DIR: cacheDir,
					},
					safetyTimeoutMs: 4_000,
					onLoginUrl: async (loginUrl) => {
						callbackResponse = await requestCallback(loginUrl, {
							error: "access_denied",
						});
						await callbackGate;
						return callbackResponse;
					},
				}),
				/callback.*safety deadline/i,
			);
			assert.ok(callbackResponse);
			assert.match(callbackResponse.body, /Key handoff failed</);
			assert.strictEqual(service.exchanges.length, 0);
		} finally {
			clearTimeout(callbackReleaseTimer);
			releaseCallback();
			await service.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("closes incomplete callback connections after sign-in timeout", async () => {
		const service = await startFakeService();
		const tempDir = makeTempDir("c8ctl-llm-incomplete-callback-");
		const cacheDir = join(tempDir, "c8run-cache");
		installFakeC8Run(cacheDir);
		let socket: Socket | undefined;
		try {
			const result = await runLlmSetup({
				args: ["--timeout", "1"],
				env: {
					C8CTL_LLM_KEY_SERVICE_URL: service.url,
					C8RUN_CACHE_DIR: cacheDir,
				},
				safetyTimeoutMs: 5_000,
				onLoginUrl: async (loginUrl) => {
					const redirectUri = loginUrl.searchParams.get("redirect_uri");
					const state = loginUrl.searchParams.get("state");
					if (!redirectUri || !state) {
						throw new Error("The login URL did not include callback details.");
					}

					const callback = new URL(redirectUri);
					socket = connectSocket({
						host: callback.hostname,
						port: Number(callback.port),
					});
					await new Promise<void>((resolveConnect, rejectConnect) => {
						socket?.once("connect", () => {
							socket?.write(
								`GET ${callback.pathname}?state=${encodeURIComponent(state)} HTTP/1.1\r\nHost: ${callback.host}\r\n`,
							);
							resolveConnect();
						});
						socket?.once("error", rejectConnect);
					});
					return undefined;
				},
			});

			assert.strictEqual(result.status, 1, `stderr: ${result.stderr}`);
			assert.match(`${result.stdout}\n${result.stderr}`, /timed out/i);
		} finally {
			socket?.destroy();
			await service.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("exchange failure serves the error page and does not change secrets", async () => {
		const service = await startFakeService({
			status: 400,
			payload: { error: "expired code" },
		});
		const tempDir = makeTempDir("c8ctl-llm-exchange-failure-");
		const cacheDir = join(tempDir, "c8run-cache");
		const captureFile = join(tempDir, "secrets.jsonl");
		const previousState = "existing secret state";
		installFakeC8Run(cacheDir);
		writeFileSync(captureFile, previousState);
		try {
			const result = await runLlmSetup({
				env: {
					C8CTL_LLM_KEY_SERVICE_URL: service.url,
					C8CTL_LLM_SECRET_CAPTURE_FILE: captureFile,
					C8RUN_CACHE_DIR: cacheDir,
				},
				onLoginUrl: async (loginUrl) =>
					requestCallback(loginUrl, { code: "expired-test-code" }),
			});
			assert.notStrictEqual(result.status, 0);
			assert.ok(result.callbackResponse);
			assert.match(result.callbackResponse.body, /Key handoff failed</);
			assert.match(
				result.callbackResponse.body,
				/Run <code>c8ctl llm configure<\/code> again in your terminal\./,
			);
			assert.strictEqual(service.exchanges.length, 1);
			assert.strictEqual(readFileSync(captureFile, "utf-8"), previousState);
			assert.ok(
				!`${result.stdout}\n${result.stderr}`.includes("expired-test-code"),
			);
		} finally {
			await service.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("does not forward the sign-in code when the exchange endpoint redirects", async () => {
		const redirectTarget = await startFakeService();
		const service = await startFakeService({
			status: 307,
			redirectTo: `${redirectTarget.url}/api/exchange`,
		});
		const tempDir = makeTempDir("c8ctl-llm-redirect-");
		const cacheDir = join(tempDir, "c8run-cache");
		const captureFile = join(tempDir, "secrets.jsonl");
		const previousState = "existing secret state";
		installFakeC8Run(cacheDir);
		writeFileSync(captureFile, previousState);
		try {
			const result = await runLlmSetup({
				env: {
					C8CTL_LLM_KEY_SERVICE_URL: service.url,
					C8CTL_LLM_SECRET_CAPTURE_FILE: captureFile,
					C8RUN_CACHE_DIR: cacheDir,
				},
				onLoginUrl: async (loginUrl) =>
					requestCallback(loginUrl, { code: "redirected-test-code" }),
			});

			assert.notStrictEqual(result.status, 0);
			assert.ok(result.callbackResponse);
			assert.match(result.callbackResponse.body, /Key handoff failed</);
			assert.strictEqual(service.exchanges.length, 1);
			assert.strictEqual(redirectTarget.exchanges.length, 0);
			assert.strictEqual(readFileSync(captureFile, "utf-8"), previousState);
		} finally {
			await service.close();
			await redirectTarget.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("secret-store errors never expose values and report partial writes", async () => {
		const service = await startFakeService();
		const tempDir = makeTempDir("c8ctl-llm-secret-error-");
		const cacheDir = join(tempDir, "c8run-cache");
		const captureFile = join(tempDir, "secrets.jsonl");
		installFakeC8Run(cacheDir);
		try {
			const result = await runLlmSetup({
				env: {
					C8CTL_LLM_KEY_SERVICE_URL: service.url,
					C8CTL_LLM_SECRET_CAPTURE_FILE: captureFile,
					C8CTL_LLM_SECRET_FAIL_NAME: "CAMUNDA_PROVIDED_LLM_API_ENDPOINT",
					C8RUN_CACHE_DIR: cacheDir,
				},
				onLoginUrl: async (loginUrl) =>
					requestCallback(loginUrl, { code: "test-code" }),
			});
			assert.notStrictEqual(result.status, 0);
			assert.ok(result.callbackResponse);
			assert.match(result.callbackResponse.body, /Key handoff failed</);
			assert.match(
				`${result.stdout}\n${result.stderr}`,
				/Earlier connector secrets may already have been updated/,
			);
			for (const value of Object.values(SECRET_VALUES)) {
				assert.ok(!`${result.stdout}\n${result.stderr}`.includes(value));
				assert.ok(
					!`${result.stdout}\n${result.stderr}`.includes(
						Buffer.from(value).toString("base64"),
					),
				);
			}
			const records: unknown[] = readFileSync(captureFile, "utf-8")
				.trim()
				.split("\n")
				.map((line): unknown => JSON.parse(line));
			assert.deepStrictEqual(records, [
				{
					name: "CAMUNDA_PROVIDED_LLM_API_KEY",
					value: SECRET_VALUES.CAMUNDA_PROVIDED_LLM_API_KEY,
				},
			]);
		} finally {
			await service.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("renders reissue note and escapes HTML in callback metadata", async () => {
		const service = await startFakeService({
			payload: {
				keyName: "c8-local-reissue",
				status: "reissued",
				githubLogin: "<script>alert(1)</script>",
				accountAgeDays: 1,
				limitUsd: 4.97,
				secrets: SECRET_VALUES,
			},
		});
		const tempDir = makeTempDir("c8ctl-llm-reissue-");
		const cacheDir = join(tempDir, "c8run-cache");
		const captureFile = join(tempDir, "secrets.jsonl");
		installFakeC8Run(cacheDir);
		try {
			const result = await runLlmSetup({
				env: {
					C8CTL_LLM_KEY_SERVICE_URL: service.url,
					C8CTL_LLM_SECRET_CAPTURE_FILE: captureFile,
					C8RUN_CACHE_DIR: cacheDir,
				},
				onLoginUrl: async (loginUrl) =>
					requestCallback(loginUrl, { code: "reissue-test-code" }),
			});
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.ok(result.callbackResponse);
			assert.strictEqual(result.callbackResponse.status, 200);
			assert.ok(
				result.callbackResponse.body.includes(
					"@&lt;script&gt;alert(1)&lt;/script&gt;",
				),
			);
			assert.ok(!result.callbackResponse.body.includes("<script>"));
			assert.doesNotMatch(result.callbackResponse.body, /\d+ days? old/);
			assert.match(
				result.callbackResponse.body,
				/Your key is ready, with \$4\.97 of credit left\./,
			);
			assert.match(
				result.callbackResponse.body,
				/Your old key is disabled, and its remaining credit moved to this key\./,
			);
		} finally {
			await service.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("renders callback success page cleanly when optional metadata is omitted", async () => {
		const service = await startFakeService({
			payload: { secrets: SECRET_VALUES },
		});
		const tempDir = makeTempDir("c8ctl-llm-minimal-");
		const cacheDir = join(tempDir, "c8run-cache");
		const captureFile = join(tempDir, "secrets.jsonl");
		installFakeC8Run(cacheDir);
		try {
			const result = await runLlmSetup({
				env: {
					C8CTL_LLM_KEY_SERVICE_URL: service.url,
					C8CTL_LLM_SECRET_CAPTURE_FILE: captureFile,
					C8RUN_CACHE_DIR: cacheDir,
				},
				onLoginUrl: async (loginUrl) =>
					requestCallback(loginUrl, { code: "minimal-test-code" }),
			});
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.ok(result.callbackResponse);
			assert.strictEqual(result.callbackResponse.status, 200);
			assert.match(result.callbackResponse.body, /Your key is ready\./);
			assert.doesNotMatch(result.callbackResponse.body, /credit left/);
			assert.doesNotMatch(result.callbackResponse.body, /\{\{[A-Z_]+\}\}/);
			assert.doesNotMatch(result.callbackResponse.body, /undefined|NaN/);
			assert.doesNotMatch(result.callbackResponse.body, /Signed in as/);
			assert.match(
				result.callbackResponse.body,
				/You can close this tab and go back to the terminal\./,
			);
		} finally {
			await service.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
