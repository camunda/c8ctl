/**
 * The CLI process must return to the prompt immediately however the npm
 * registry is blocked. A DNS lookup or TCP connect that never answers can't
 * be cancelled in-process and holds the event loop open, so the CLI must not
 * make one: the check runs in a detached worker.
 *
 * The preload (passed via NODE_OPTIONS, so the worker inherits it) makes any
 * registry lookup or fetch in the CLI process hang on a ref'd timer — the same shape
 * as a resolver that never answers. In the worker it only records that the
 * worker was launched, then exits, so no real network call is made.
 */

import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";
import { asyncSpawn } from "../utils/spawn.ts";

test("CLI exits promptly and leaves the check to the worker when the registry hangs", async () => {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-update-cli-"));
	const workerMarker = join(dir, "worker-launched");
	const preload = join(dir, "preload.mjs");
	const runtimeUrl = pathToFileURL(resolve("src/core/runtime.ts")).href;
	writeFileSync(
		preload,
		[
			'import dns from "node:dns";',
			'import { writeFileSync } from "node:fs";',
			'import { syncBuiltinESMExports } from "node:module";',
			'if (process.argv[1]?.includes("update-check-worker")) {',
			`	writeFileSync(${JSON.stringify(workerMarker)}, process.argv[2] ?? "");`,
			"	process.exit(0);",
			"}",
			"const lookup = dns.lookup;",
			"dns.lookup = function (host, ...rest) {",
			'	if (host !== "registry.npmjs.org") return lookup.call(this, host, ...rest);',
			'	process.stderr.write("[registry-lookup]\\n");',
			"	setTimeout(() => {}, 60_000);",
			"};",
			"syncBuiltinESMExports();",
			"const fetch = globalThis.fetch;",
			"globalThis.fetch = (url, ...rest) => {",
			'	if (!String(url).includes("registry.npmjs.org")) return fetch(url, ...rest);',
			'	process.stderr.write("[registry-lookup]\\n");',
			"	return new Promise(() => setTimeout(() => {}, 60_000));",
			"};",
			// Pretend to be a released build so the check runs at all.
			`const { c8ctl } = await import(${JSON.stringify(runtimeUrl)});`,
			'c8ctl.env.version = "1.0.0";',
		].join("\n"),
	);

	const result = await asyncSpawn("node", ["src/index.ts", "--version"], {
		env: {
			...process.env,
			C8CTL_DATA_DIR: dir,
			CI: "",
			NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
		},
		// Safety net only. The registry stub never answers, so a CLI that
		// awaited the check could not exit on its own: exit 0 before this
		// kill (plus no registry lookup) is the signal, not a stopwatch that
		// a cold start on a loaded host can exceed.
		timeout: DEFAULT_CLI_TIMEOUT,
	});
	assert.strictEqual(result.status, 0, result.stderr);
	assert.match(result.stdout, /c8ctl v/);
	assert.doesNotMatch(result.stderr, /\[registry-lookup\]/);

	// The worker is detached, so it may still be starting.
	const deadline = Date.now() + DEFAULT_CLI_TIMEOUT;
	while (!existsSync(workerMarker) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.ok(existsSync(workerMarker), "worker was not launched");
});

test("worker process records the registry's version", async () => {
	// A slow-ish registry: the worker must stay alive until it answers.
	const server = createServer((_req, res) => {
		setTimeout(() => {
			res.end(JSON.stringify({ latest: "9.9.9" }));
		}, 200);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const address = server.address();
	assert.ok(address && typeof address === "object");

	const dir = mkdtempSync(join(tmpdir(), "c8ctl-update-worker-"));
	const preload = join(dir, "preload.mjs");
	writeFileSync(
		preload,
		[
			"const fetch = globalThis.fetch;",
			`globalThis.fetch = (_url, init) => fetch("http://127.0.0.1:${address.port}/", init);`,
		].join("\n"),
	);

	try {
		const result = await asyncSpawn(
			"node",
			[
				"--import",
				pathToFileURL(preload).href,
				"src/core/update-check-worker.ts",
			],
			{
				env: { ...process.env, C8CTL_DATA_DIR: dir },
				timeout: DEFAULT_CLI_TIMEOUT,
			},
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const state = JSON.parse(
			readFileSync(join(dir, "update-check.json"), "utf-8"),
		);
		assert.deepStrictEqual(state.versions, { latest: "9.9.9" });
	} finally {
		await new Promise((r) => server.close(r));
	}
});

test("worker exits at its deadline when the registry never answers", async () => {
	// fetch never settles and a ref'd handle stays open, like a getaddrinfo
	// that never returns: only the worker's deadline can end the process.
	// Long timers are sped up 20x so the test needn't wait the full deadline.
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-update-deadline-"));
	const preload = join(dir, "preload.mjs");
	writeFileSync(
		preload,
		[
			"setInterval(() => {}, 1000);",
			"globalThis.fetch = () => new Promise(() => {});",
			"const setTimeout_ = globalThis.setTimeout;",
			"globalThis.setTimeout = (fn, ms, ...args) =>",
			"	setTimeout_(fn, ms >= 5000 ? ms / 20 : ms, ...args);",
		].join("\n"),
	);

	const result = await asyncSpawn(
		"node",
		[
			"--import",
			pathToFileURL(preload).href,
			"src/core/update-check-worker.ts",
		],
		{
			env: { ...process.env, C8CTL_DATA_DIR: dir },
			timeout: DEFAULT_CLI_TIMEOUT,
		},
	);

	// fetch never settles and a ref'd interval keeps the loop alive, so a
	// clean exit 0 before the safety-net kill can only come from the
	// worker's own deadline. No stopwatch: a cold start on a loaded host
	// can take longer than any tight budget.
	assert.strictEqual(result.status, 0, result.stderr);
	assert.ok(!result.timedOut, "worker had to be killed at the safety net");
});

// NODE_USE_ENV_PROXY landed in Node 24.5 and 22.21.
const [major, minor] = process.versions.node.split(".").map(Number);
const envProxySupported =
	major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);

test("worker honours the env proxy", {
	skip: !envProxySupported && "NODE_USE_ENV_PROXY unsupported",
}, async () => {
	// A blocked network may only reach npm through a proxy.
	let resolveRequest: (line: string) => void = () => {};
	const request = new Promise<string>((r) => {
		resolveRequest = r;
	});
	const proxy = createTcpServer((socket) => {
		socket.once("data", (chunk) => {
			resolveRequest(chunk.toString().split("\r\n")[0]);
			socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
		});
	});
	await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
	const address = proxy.address();
	assert.ok(address && typeof address === "object");

	const dir = mkdtempSync(join(tmpdir(), "c8ctl-update-proxy-"));
	try {
		const env: NodeJS.ProcessEnv = {
			...process.env,
			C8CTL_DATA_DIR: dir,
			NODE_USE_ENV_PROXY: "1",
			HTTPS_PROXY: `http://127.0.0.1:${address.port}`,
			NO_PROXY: "",
		};
		// Node reads the lowercase variants ahead of the uppercase ones, so an
		// inherited https_proxy or no_proxy would bypass the test proxy.
		delete env.https_proxy;
		delete env.http_proxy;
		delete env.no_proxy;
		const result = await asyncSpawn(
			"node",
			["src/core/update-check-worker.ts"],
			{
				env,
				timeout: DEFAULT_CLI_TIMEOUT,
			},
		);
		assert.strictEqual(result.status, 0, result.stderr);
		// The worker has exited, so a proxied request has already arrived.
		const firstLine = await Promise.race([
			request,
			// Safety net only (unref'd so it never holds the run open): the
			// request has normally arrived before the worker exited.
			new Promise((r) =>
				setTimeout(r, 30_000, "no request reached the proxy").unref(),
			),
		]);
		assert.strictEqual(firstLine, "CONNECT registry.npmjs.org:443 HTTP/1.1");
	} finally {
		await new Promise((r) => proxy.close(r));
	}
});
