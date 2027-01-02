/**
 * Where c8ctl shows a target, it names the user and the component of the
 * stored login: on stderr, without a token, and only if there is a login.
 */

import assert from "node:assert";
import { spawn } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { COMMAND_DISPATCH } from "../../src/command-dispatch.ts";
import type { C8ctlContext } from "../../src/core/index.ts";
import { createDryRun } from "../../src/framework/command-framework.ts";
import {
	addExtension,
	addProfile,
	authLogin,
	authLogout,
	trustAuthHost,
} from "../../src/services/index.ts";
import { c8WithOptions } from "../utils/cli.ts";
import { type FakeIdp, startFakeIdp } from "../utils/fake-idp.ts";
import { makeMockClient, makeMockLogger } from "../utils/mocks.ts";

// The login client refuses a directory that the group can write to.
process.umask(0o022);

const CLI = resolve("src/index.ts");
const FAKE_TTY = pathToFileURL(resolve("tests/utils/fake-tty.ts")).href;
const BPMN = resolve("tests/fixtures/simple.bpmn");
const HOOK = `import { registerHooks } from "node:module";
	registerHooks({ resolve(specifier, context, next) {
		if (specifier.includes("security-client")) console.error("LOADED");
		return next(specifier, context);
	} });`;
const READS = `import fs from "node:fs";
	import { syncBuiltinESMExports } from "node:module";
	for (const name of ["openSync", "readFileSync"]) {
		const original = fs[name];
		fs[name] = (path, ...rest) => {
			const file = /(profiles|settings)\\.json$/.exec(String(path));
			if (file) console.error("READ " + file[0]);
			return original(path, ...rest);
		};
	}
	syncBuiltinESMExports();`;

let dir: string;
let dataDir: string;
let idp: FakeIdp;
let ctx: C8ctlContext;

beforeEach(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "c8ctl-login-target-")));
	dataDir = join(dir, "data");
	idp = await startFakeIdp();
	ctx = {
		dataDir,
		modelerDir: join(dir, "modeler"),
		openUrl: (url) => {
			void idp.browse(url);
		},
	};
	await addProfile(
		{
			profile: {
				name: "p",
				baseUrl: `${idp.url}/v2`,
				username: "machine",
				password: "pw",
			},
		},
		ctx,
	);
	const spec = join(dir, "ext.json");
	writeFileSync(
		spec,
		JSON.stringify({
			openapi: "3.0.3",
			info: { title: "Ext", version: "1" },
			paths: {
				"/things": {
					get: {
						operationId: "listThings",
						responses: { 200: { description: "ok" } },
					},
				},
			},
		}),
	);
	await addExtension(
		{
			name: "ext",
			spec: { file: spec },
			baseUrl: "https://ext.example.com/api",
			profile: "p",
		},
		ctx,
	);
});

afterEach(async () => {
	await idp.close();
	rmSync(dir, { recursive: true, force: true });
});

async function login() {
	await trustAuthHost({ issuer: idp.url, host: idp.host }, ctx);
	await authLogin({ profile: "p" }, ctx);
	idp.paths.length = 0;
}

/** Log in to a Modeler connection, which has no id in c8ctl's profiles. */
async function loginToModelerConnection() {
	const modelerDir = join(dir, "modeler");
	mkdirSync(modelerDir);
	writeFileSync(
		join(modelerDir, "settings.json"),
		JSON.stringify({
			"connectionManagerPlugin.c8connections": [
				{
					id: "conn-1",
					name: "Local",
					targetType: "selfHosted",
					contactPoint: `${idp.url}/m`,
				},
			],
		}),
	);
	await trustAuthHost({ issuer: idp.url, host: idp.host }, ctx);
	await authLogin({ profile: "modeler:Local" }, ctx);
	idp.paths.length = 0;
}

const env = () => ({
	C8CTL_DATA_DIR: dataDir,
	C8CTL_MODELER_DIR: join(dir, "modeler"),
	HOME: dir,
	USERPROFILE: dir,
});

const cli = (args: string[], extra: Record<string, string> = {}) =>
	c8WithOptions(
		{
			isolatedEnv: true,
			env: { ...env(), ...extra },
			nodeArgs: [
				"--import",
				`data:text/javascript,${encodeURIComponent(HOOK)}`,
			],
		},
		...args,
	);

/** The reads of the profile files by a command, in order. */
async function profileReads(args: string[]): Promise<string[]> {
	const result = await c8WithOptions(
		{
			isolatedEnv: true,
			env: env(),
			nodeArgs: [
				"--import",
				`data:text/javascript,${encodeURIComponent(READS)}`,
			],
		},
		...args,
	);
	assert.strictEqual(result.status, 0, result.stderr);
	return result.stderr.match(/READ \S+/g) ?? [];
}

/** The stored access and refresh tokens: no output may contain one. */
function storedTokens(): string[] {
	const auth = join(dataDir, "auth");
	return readdirSync(auth)
		.filter((name) => name.endsWith(".json"))
		.flatMap((name) => {
			const { tokens } = JSON.parse(readFileSync(join(auth, name), "utf8"));
			for (const field of ["accessToken", "refreshToken"]) {
				assert.ok(tokens[field], `the login stores its ${field}`);
			}
			return [tokens.accessToken, tokens.refreshToken];
		});
}

const COMMANDS: Record<string, string[]> = {
	"a registry operation": ["get", "topology", "--profile", "p", "--dry-run"],
	"a command handler": ["list", "pi", "--profile", "p", "--dry-run"],
	deploy: ["deploy", BPMN, "--profile", "p", "--dry-run"],
	"cluster-api": [
		"cluster-api",
		"topology",
		"get",
		"--profile",
		"p",
		"--dry-run",
	],
	"feel evaluate": [
		"feel",
		"evaluate",
		"1+1",
		"--engine",
		"cluster",
		"--profile",
		"p",
		"--dry-run",
	],
	"use profile": ["use", "profile", "p"],
	"which profile": ["which", "profile"],
	"list profiles": ["list", "profiles"],
};

describe("the login of a shown target", () => {
	for (const mode of ["text", "json"]) {
		test(`is named on stderr only, in ${mode} mode`, async () => {
			const run = (args: string[]) =>
				cli(mode === "json" ? [...args, "--json"] : args);
			// Later commands then resolve "p" as the active profile.
			await cli(["use", "profile", "p"]);
			const before = new Map<string, Awaited<ReturnType<typeof cli>>>();
			for (const [name, args] of Object.entries(COMMANDS)) {
				const result = await run(args);
				assert.strictEqual(result.status, 0, `${name}: ${result.stderr}`);
				assert.doesNotMatch(result.stderr, /LOADED|the login of/, name);
				before.set(name, result);
			}
			await login();
			const tokens = storedTokens();
			assert.ok(tokens.length > 0);
			for (const [name, args] of Object.entries(COMMANDS)) {
				const result = await run(args);
				assert.strictEqual(result.status, 0, `${name}: ${result.stderr}`);
				assert.strictEqual(result.stdout, before.get(name)?.stdout, name);
				assert.ok(
					result.stderr.includes(`the login of user 'demo' at ${idp.url}`),
					`${name}: ${result.stderr}`,
				);
				assert.strictEqual(
					result.stderr.split("the login of").length,
					2,
					`${name}: once`,
				);
				for (const token of tokens) {
					assert.ok(!(result.stdout + result.stderr).includes(token), name);
				}
			}
			assert.deepStrictEqual(idp.paths, [], "nothing was sent");
		});
	}

	test("an expired login is named without a refresh", async () => {
		await cli(["use", "profile", "p"]);
		idp.tokenLifetime = 1;
		await login();
		await sleep(1100);
		for (const [name, args] of Object.entries(COMMANDS)) {
			const result = await cli(args);
			assert.strictEqual(result.status, 0, `${name}: ${result.stderr}`);
			assert.ok(
				result.stderr.includes(`the login of user 'demo' at ${idp.url}`),
				`${name}: ${result.stderr}`,
			);
			assert.deepStrictEqual(idp.paths, [], `${name}: nothing was sent`);
		}
	});

	test("list profiles reads the profiles again only for a login", async () => {
		const reads = () => profileReads(["list", "profiles"]);
		// What the command reads for its table, as before logins were shown.
		const table = [
			"READ profiles.json",
			"READ profiles.json",
			"READ settings.json",
			"READ settings.json",
		];
		await loginToModelerConnection();
		assert.ok((await reads()).length > table.length, "with a login");
		await authLogout({ profile: "modeler:Local" }, ctx);
		assert.deepStrictEqual(await reads(), table, "after a logout");
		rmSync(join(dataDir, "auth"), { recursive: true });
		assert.deepStrictEqual(await reads(), table, "no auth directory");
	});

	test("an extension names its own host, not the one of its profile", async () => {
		const args = ["ext", "things", "list", "--profile", "p", "--dry-run"];
		const before = await cli(args);
		assert.strictEqual(before.status, 0, before.stderr);
		assert.doesNotMatch(before.stderr, /LOADED/);
		await login();
		const result = await cli(args);
		assert.strictEqual(result.stdout, before.stdout);
		assert.match(
			result.stderr,
			/login of user 'demo' at https:\/\/ext\.example\.com\n/,
		);
	});

	test("an extension dry run without a login reads the profiles as often as before", async () => {
		const args = ["ext", "things", "list", "--profile", "p", "--dry-run"];
		// What the command read before logins were shown; settings.json never.
		assert.deepStrictEqual(
			await profileReads(args),
			Array(4).fill("READ profiles.json"),
		);
	});

	test("a cluster-api preview run in-process names the login of its profile", async () => {
		const load = COMMAND_DISPATCH.get("cluster-api:");
		assert.ok(load, "no cluster-api command in the dispatch map");
		const command = await load();
		const preview = async () => {
			const infos: unknown[][] = [];
			const json: unknown[] = [];
			await command.execute(
				{
					client: makeMockClient({ getConfig: () => ({}) }),
					logger: makeMockLogger({
						info: (...args: unknown[]) => void infos.push(args),
						json: (data: unknown) => void json.push(data),
					}),
					tenantId: undefined,
					resource: "topology",
					positionals: ["get"],
					sortOrder: "asc",
					sortBy: undefined,
					limit: undefined,
					all: undefined,
					between: undefined,
					dateField: undefined,
					isDryRun: true,
					dryRun: createDryRun(true),
					verbose: true,
					quiet: false,
					profile: "p",
					yes: false,
				},
				{},
				[],
			);
			return { infos, json };
		};
		const saved = process.env.C8CTL_DATA_DIR;
		process.env.C8CTL_DATA_DIR = dataDir;
		try {
			const before = await preview();
			assert.deepStrictEqual(before.infos, []);
			assert.deepStrictEqual(before.json, [
				{
					dryRun: true,
					command: "cluster-api topology get",
					method: "GET",
					url: `${idp.url}/v2/topology`,
				},
			]);
			await login();
			const after = await preview();
			assert.deepStrictEqual(after.json, before.json);
			assert.deepStrictEqual(after.infos, [
				[`Uses the login of user 'demo' at ${idp.url}`, { stream: "stderr" }],
			]);
			assert.deepStrictEqual(idp.paths, [], "nothing was sent");
		} finally {
			if (saved === undefined) delete process.env.C8CTL_DATA_DIR;
			else process.env.C8CTL_DATA_DIR = saved;
		}
	});

	test("a connection from env vars and --quiet name no login", async () => {
		await login();
		const fromEnv = await cli(["get", "topology", "--dry-run"], {
			CAMUNDA_BASE_URL: idp.url,
		});
		assert.strictEqual(fromEnv.status, 0, fromEnv.stderr);
		assert.doesNotMatch(fromEnv.stderr, /LOADED|the login of/);
		const quiet = await cli([...COMMANDS.deploy, "--quiet"]);
		assert.strictEqual(quiet.status, 0, quiet.stderr);
		assert.doesNotMatch(quiet.stderr, /the login of/);
	});

	test("an active profile over env vars warns as often as before", async () => {
		await cli(["use", "profile", "p"]);
		const warnings = async () => {
			const { stderr } = await cli(["get", "topology", "--dry-run"], {
				CAMUNDA_BASE_URL: "http://localhost:1",
			});
			return stderr.split("is overriding").length;
		};
		const before = await warnings();
		await login();
		assert.strictEqual(await warnings(), before);
	});

	test("a profile replaced from an env file names the login it keeps", async () => {
		const file = join(dir, "cluster.env");
		writeFileSync(file, `CAMUNDA_BASE_URL=${idp.url}\n`);
		const args = ["add", "profile", "p", "--from-file", file];
		const before = await cli(args);
		assert.strictEqual(before.status, 0, before.stderr);
		assert.doesNotMatch(before.stderr, /LOADED|the login of/);
		await login();
		const result = await cli(args);
		assert.strictEqual(result.stdout, before.stdout);
		assert.ok(
			result.stderr.includes(`the login of user 'demo' at ${idp.url}\n`),
			result.stderr,
		);
	});

	test("a damaged login does not fail the command", async () => {
		await login();
		const auth = join(dataDir, "auth");
		for (const file of readdirSync(auth)) {
			if (file.endsWith(".json")) writeFileSync(join(auth, file), "{");
		}
		const result = await cli(COMMANDS.deploy);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.ok(result.stderr.includes(`unknown user at ${idp.url}`));
	});

	test("mcp-proxy names the login and keeps stdout for the protocol", async () => {
		await login();
		const { stdout, stderr } = await interact(
			["mcp-proxy", "--profile", "p"],
			"the login of",
			false,
		);
		assert.ok(stderr.includes(`user 'demo' at ${idp.url}`), stderr);
		assert.doesNotMatch(stdout, /the login of/);
	});

	for (const args of [
		["use", "profile"],
		["deploy", BPMN],
	]) {
		test(`the choices of '${args[0]}' name the login`, async () => {
			await login();
			const { stdout, stderr } = await interact(args, "(login of", true);
			assert.ok(
				(stdout + stderr).includes(`(login of user 'demo' at ${idp.url})`),
				stdout + stderr,
			);
			assert.deepStrictEqual(idp.paths, []);
		});

		test(`the choices of '${args[0]}' name the login of a Modeler connection`, async () => {
			await loginToModelerConnection();
			const { stdout, stderr } = await interact(args, "(login of", true);
			assert.ok(
				(stdout + stderr).includes(`(login of user 'demo' at ${idp.url}/m)`),
				stdout + stderr,
			);
			assert.deepStrictEqual(idp.paths, []);
		});
	}

	test("list profiles names the login of a Modeler connection", async () => {
		await loginToModelerConnection();
		const result = await cli(["list", "profiles"]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.ok(
			result.stderr.includes(
				`Profile 'modeler:Local' uses the login of user 'demo' at ${idp.url}/m\n`,
			),
			result.stderr,
		);
		assert.doesNotMatch(result.stdout, /the login of/);
	});
});

/** Run the CLI until it printed `until`, then stop it. */
function interact(args: string[], until: string, tty: boolean) {
	return new Promise<{ stdout: string; stderr: string }>((done, fail) => {
		const child = spawn(
			process.execPath,
			[...(tty ? ["--import", FAKE_TTY] : []), CLI, ...args],
			{
				env: { PATH: process.env.PATH, ...env() },
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
		const check = () => {
			if ((stdout + stderr).includes(until)) {
				// Let the rest of the line arrive.
				setTimeout(() => child.kill("SIGKILL"), 200);
			}
		};
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
			check();
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
			check();
		});
		child.on("error", fail);
		child.on("close", () => {
			clearTimeout(timer);
			done({ stdout, stderr });
		});
	});
}
