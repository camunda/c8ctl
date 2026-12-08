/**
 * Unit tests for the `c8ctl setup` prerequisite checks.
 *
 * The checks take their inputs (Node.js version, platform, fetch and
 * environment) as parameters, so every outcome is tested without the
 * real runtime or network.
 */

import assert from "node:assert";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import type { SetupComponentId } from "../../default-plugins/setup/helpers.ts";
import {
	checkNetwork,
	checkNodeVersion,
	checkPlatform,
	checkPrerequisites,
	checkSetupEnvironment,
	formatPrerequisiteFailures,
	MANUAL_SETUP_LINKS,
	type PrerequisiteFetch,
	REQUIRED_NODE_RANGE,
} from "../../default-plugins/setup/prerequisites.ts";

const DEFAULT_HOST = "https://downloads.camunda.cloud/release/camunda/c8run/";

/** A fetch stub that records requests and answers with `respond`. */
function stubFetch(respond: (url: string) => Promise<unknown>) {
	const calls: { url: string; method: string; redirect: string }[] = [];
	const fetch: PrerequisiteFetch = (url, init) => {
		calls.push({ url, method: init.method, redirect: init.redirect });
		return respond(url);
	};
	return { fetch, calls };
}

function connectionError(code: string): Error {
	return new TypeError("fetch failed", {
		cause: Object.assign(new Error(code), { code }),
	});
}

describe("checkNodeVersion()", () => {
	test("the required range is the engines.node range in package.json", () => {
		const pkg = JSON.parse(
			readFileSync(
				join(import.meta.dirname, "..", "..", "package.json"),
				"utf-8",
			),
		);
		assert.strictEqual(REQUIRED_NODE_RANGE, pkg.engines.node);
	});

	test("passes for a version in range", () => {
		const result = checkNodeVersion({ version: "24.20.0", range: ">=22.20.0" });
		assert.strictEqual(result.ok, true);
		assert.match(result.detail, /24\.20\.0/);
	});

	test("passes for the exact minimum", () => {
		assert.strictEqual(
			checkNodeVersion({ version: "22.20.0", range: ">=22.20.0" }).ok,
			true,
		);
	});

	test("fails for an older version, naming both versions and how to fix it", () => {
		const result = checkNodeVersion({ version: "22.19.0", range: ">=22.20.0" });
		assert.strictEqual(result.ok, false);
		assert.match(result.detail, /22\.19\.0/);
		assert.match(result.detail, />=22\.20\.0/);
		assert.match(result.hint ?? "", /nodejs\.org/);
	});

	test("accepts prerelease builds that are otherwise in range", () => {
		assert.strictEqual(
			checkNodeVersion({ version: "25.0.0-nightly2026111", range: ">=22.20.0" })
				.ok,
			true,
		);
	});
});

describe("checkPlatform()", () => {
	// Exactly the builds published on the Camunda Download Center:
	// darwin-aarch64, darwin-x86_64, linux-x86_64, windows-x86_64.
	for (const [platform, arch] of [
		["darwin", "x64"],
		["darwin", "arm64"],
		["linux", "x64"],
		["win32", "x64"],
	] as const) {
		test(`supports ${platform} ${arch}`, () => {
			assert.strictEqual(checkPlatform({ platform, arch }).ok, true);
		});
	}

	for (const [platform, arch] of [
		["win32", "arm64"],
		["linux", "arm64"],
		["freebsd", "x64"],
		["aix", "ppc64"],
		["linux", "ia32"],
		["linux", "s390x"],
	] as const) {
		test(`rejects ${platform} ${arch}, naming it`, () => {
			const result = checkPlatform({ platform, arch });
			assert.strictEqual(result.ok, false);
			assert.match(result.detail, new RegExp(`${platform}.*${arch}`));
		});
	}

	test("the failure hint lists exactly the supported combinations", () => {
		const { hint } = checkPlatform({ platform: "win32", arch: "arm64" });
		assert.match(hint ?? "", /macOS \(x64, arm64\)/);
		assert.match(hint ?? "", /Linux \(x64\)/);
		assert.match(hint ?? "", /Windows \(x64\)/);
	});
});

describe("checkNetwork()", () => {
	for (const status of [200, 301, 403, 404]) {
		test(`any HTTP response (${status}) means the host is reachable`, async () => {
			const { fetch, calls } = stubFetch(
				async () => new Response(null, { status }),
			);
			const result = await checkNetwork({ fetch, env: {} });
			assert.strictEqual(result.ok, true, result.detail);
			// Redirects are not followed: the redirect itself is the answer.
			assert.deepStrictEqual(calls, [
				{ url: DEFAULT_HOST, method: "HEAD", redirect: "manual" },
			]);
		});
	}

	test("a connection failure fails, naming the host and the cause", async () => {
		const { fetch } = stubFetch(async () => {
			throw connectionError("ENOTFOUND");
		});
		const result = await checkNetwork({ fetch, env: {} });
		assert.strictEqual(result.ok, false);
		assert.match(result.detail, /downloads\.camunda\.cloud/);
		assert.match(result.detail, /ENOTFOUND/);
		assert.match(result.hint ?? "", /NODE_USE_ENV_PROXY=1/);
	});

	test("an unanswered request times out and fails", async () => {
		const fetch: PrerequisiteFetch = (_url, init) =>
			new Promise((_resolve, reject) => {
				init.signal.addEventListener("abort", () => reject(init.signal.reason));
			});
		const result = await checkNetwork({ fetch, env: {}, timeoutMs: 20 });
		assert.strictEqual(result.ok, false);
		assert.match(result.detail, /timed out/);
	});

	test("HTTPS_PROXY without NODE_USE_ENV_PROXY gets the specific proxy hint", async () => {
		const { fetch } = stubFetch(async () => {
			throw connectionError("ECONNREFUSED");
		});
		const result = await checkNetwork({
			fetch,
			env: { HTTPS_PROXY: "http://proxy.example:3128" },
		});
		assert.match(result.hint ?? "", /HTTPS_PROXY is set/);
	});

	test("a TLS certificate failure recommends the system CA certificate", async () => {
		const { fetch } = stubFetch(async () => {
			throw connectionError("SELF_SIGNED_CERT_IN_CHAIN");
		});
		const result = await checkNetwork({ fetch, env: {} });
		assert.strictEqual(result.ok, false);
		assert.match(result.hint ?? "", /NODE_EXTRA_CA_CERTS/);
		assert.match(result.hint ?? "", /NODE_USE_ENV_PROXY=1/);
	});

	test("checks the C8CTL_C8RUN_DOWNLOAD_URL mirror when it is set", async () => {
		const { fetch, calls } = stubFetch(async () => {
			throw connectionError("ECONNREFUSED");
		});
		const result = await checkNetwork({
			fetch,
			env: { C8CTL_C8RUN_DOWNLOAD_URL: "https://mirror.example/c8run" },
		});
		assert.strictEqual(calls[0].url, "https://mirror.example/c8run/");
		assert.match(result.detail, /mirror\.example/);
		assert.match(result.hint ?? "", /C8CTL_C8RUN_DOWNLOAD_URL/);
	});

	test("a query string or fragment in a mirror URL is not shown", async () => {
		for (const respond of [
			async () => new Response(null, { status: 200 }),
			async () => {
				throw connectionError("ECONNREFUSED");
			},
		]) {
			const { fetch } = stubFetch(respond);
			const result = await checkNetwork({
				fetch,
				env: {
					C8CTL_C8RUN_DOWNLOAD_URL:
						"https://mirror.example/c8run?token=abc123#part",
				},
			});
			assert.doesNotMatch(`${result.detail} ${result.hint}`, /abc123|part/);
			assert.match(result.detail, /mirror\.example\/c8run\/?\?<redacted>/);
		}
	});

	for (const [url, problem] of [
		["https://user:secret@mirror.example/c8run", /contains credentials/],
		["not a url", /not a valid URL/],
		["ftp://mirror.example/c8run", /unsupported protocol ftp:/],
	] as const) {
		test(`a mirror URL that cannot work fails without a request: ${url}`, async () => {
			const { fetch, calls } = stubFetch(async () => new Response(null));
			const result = await checkNetwork({
				fetch,
				env: { C8CTL_C8RUN_DOWNLOAD_URL: url },
			});
			assert.strictEqual(result.ok, false);
			assert.strictEqual(calls.length, 0);
			assert.match(result.detail, problem);
			assert.doesNotMatch(`${result.detail} ${result.hint}`, /secret/);
		});
	}

	test("a credentials mirror URL never reaches the real fetch or prints the password", async () => {
		const result = await checkNetwork({
			env: {
				C8CTL_C8RUN_DOWNLOAD_URL: "https://user:secret@mirror.example/c8run",
			},
		});
		assert.strictEqual(result.ok, false);
		assert.doesNotMatch(formatPrerequisiteFailures([result]), /secret/);
	});

	test("an error without a code is reported generically, not by its message", async () => {
		const { fetch } = stubFetch(async () => {
			throw new Error("boom at https://user:hunter2@mirror.example/");
		});
		const result = await checkNetwork({ fetch, env: {} });
		assert.strictEqual(result.ok, false);
		assert.match(result.detail, /connection failed/);
		assert.doesNotMatch(result.detail, /hunter2|boom/);
	});
});

describe("checkPrerequisites()", () => {
	test("runs every check in order", async () => {
		const { fetch } = stubFetch(
			async () => new Response(null, { status: 200 }),
		);
		const results = await checkPrerequisites({
			version: "24.20.0",
			platform: "linux",
			arch: "x64",
			fetch,
			env: {},
		});
		assert.deepStrictEqual(
			results.map((r) => [r.id, r.ok]),
			[
				["node", true],
				["platform", true],
				["network", true],
			],
		);
	});
});

describe("checkSetupEnvironment()", () => {
	test("checks only hosts and paths needed by the selected components", async () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-setup-environment-"));
		const home = join(root, "home");
		mkdirSync(join(home, ".claude"), { recursive: true });
		const env = {
			HOME: home,
			USERPROFILE: home,
			PATH: "",
			CLAUDE_CONFIG_DIR: join(home, ".claude"),
			C8RUN_CACHE_DIR: join(root, "cache"),
		};
		const requestedHosts: string[] = [];
		const checkedCommands: string[] = [];
		const options = {
			home,
			cwd: root,
			dataDir: join(root, "data"),
			modelerDataDir: join(root, "modeler-data"),
			env,
			platform: process.platform,
			arch: process.arch,
			fetch: async (url: string) => {
				requestedHosts.push(url);
				return new Response(null, { status: 200 });
			},
			commandRunner: (command: string) => {
				checkedCommands.push(command);
				return {
					status: 0,
					stdout: "gh version 2.95.0 (2026-01-01)\n",
					stderr: "",
				};
			},
		};
		try {
			const cluster = await checkSetupEnvironment({
				...options,
				selected: new Set<SetupComponentId>(["cluster"]),
			});
			const clusterIds = cluster.map(({ id }) => id);
			assert.ok(clusterIds.includes("c8run-host"));
			assert.ok(clusterIds.includes("c8run-cache"));
			assert.ok(!clusterIds.includes("github-host"));
			assert.ok(!clusterIds.includes("github-cli"));
			assert.deepEqual(checkedCommands, []);
			assert.deepEqual(requestedHosts, [
				"https://downloads.camunda.cloud/release/camunda/c8run/",
			]);

			requestedHosts.length = 0;
			const skills = await checkSetupEnvironment({
				...options,
				selected: new Set<SetupComponentId>(["skills"]),
			});
			const skillsIds = skills.map(({ id }) => id);
			assert.ok(skillsIds.includes("github-host"));
			assert.ok(skillsIds.includes("github-cli"));
			assert.ok(skillsIds.some((id) => id.startsWith("skills-dir-")));
			assert.ok(!skillsIds.includes("c8run-host"));
			assert.deepEqual(checkedCommands, ["gh"]);
			assert.deepEqual(requestedHosts, ["https://api.github.com/"]);

			requestedHosts.length = 0;
			const blueprint = await checkSetupEnvironment({
				...options,
				selected: new Set<SetupComponentId>(["blueprint"]),
			});
			const blueprintIds = blueprint.map(({ id }) => id);
			assert.ok(blueprintIds.includes("github-host"));
			assert.ok(blueprintIds.includes("github-raw-host"));
			assert.deepEqual(
				requestedHosts.sort(),
				[
					"https://api.github.com/",
					"https://raw.githubusercontent.com/",
				].sort(),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("checks Windows Modeler readiness with winget", async () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-setup-windows-"));
		const checkedCommands: string[] = [];
		try {
			const checks = await checkSetupEnvironment({
				selected: new Set<SetupComponentId>(["modeler"]),
				cwd: root,
				dataDir: join(root, "data"),
				modelerDataDir: join(root, "modeler-data"),
				platform: "win32",
				arch: "x64",
				home: root,
				env: {
					USERPROFILE: root,
					LOCALAPPDATA: root,
					PATH: "",
				},
				fetch: async () => new Response(null, { status: 200 }),
				commandRunner: (command, args) => {
					checkedCommands.push(`${command} ${args.join(" ")}`);
					return args[0] === "list"
						? { status: 0x8a150014, stdout: "", stderr: "" }
						: { status: 0, stdout: "v1.11.400\n", stderr: "" };
				},
			});
			assert.deepEqual(checkedCommands, [
				"winget --version",
				"winget list --id Camunda.Modeler --exact --source winget",
				"winget --version",
			]);
			assert.equal(checks.find(({ id }) => id === "winget")?.status, "pass");
			const installDirectory = checks.find(
				({ id }) => id === "modeler-install-dir",
			);
			assert.ok(
				installDirectory,
				"expected the Modeler install directory check",
			);
			assert.match(installDirectory.detail, /Programs[\\/]+Camunda Modeler/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("reports a timed-out winget package query as a Modeler install-state issue", async () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-setup-winget-timeout-"));
		try {
			const checks = await checkSetupEnvironment({
				selected: new Set<SetupComponentId>(["modeler"]),
				cwd: root,
				dataDir: join(root, "data"),
				modelerDataDir: join(root, "modeler-data"),
				platform: "win32",
				arch: "x64",
				home: root,
				env: {
					HOME: root,
					USERPROFILE: root,
					LOCALAPPDATA: join(root, "local"),
					PATH: "",
				},
				fetch: async () => new Response(null, { status: 200 }),
				commandRunner: (command, args) =>
					args[0] === "list"
						? {
								status: null,
								stdout: "",
								stderr: "",
								error: Object.assign(
									new Error(`spawnSync ${command} ETIMEDOUT`),
									{ code: "ETIMEDOUT" },
								),
							}
						: { status: 0, stdout: "v1.11.400\n", stderr: "" },
			});
			const installState = checks.find(
				({ id }) => id === "modeler-install-state",
			);
			assert.ok(installState, "expected a Modeler install-state check");
			assert.equal(installState.status, "fail");
			assert.match(installState.detail, /ETIMEDOUT/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("checks only the effective skills directory when Claude config is overridden", async () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-setup-skills-override-"));
		const home = join(root, "home");
		const defaultConfig = join(home, ".claude");
		const configOverride = join(root, "claude-config");
		mkdirSync(defaultConfig, { recursive: true });
		mkdirSync(configOverride, { recursive: true });
		const probedDirectories: string[] = [];
		try {
			const checks = await checkSetupEnvironment({
				selected: new Set<SetupComponentId>(["skills"]),
				cwd: root,
				dataDir: join(root, "data"),
				modelerDataDir: join(root, "modeler-data"),
				home,
				env: {
					HOME: home,
					USERPROFILE: home,
					CLAUDE_CONFIG_DIR: configOverride,
					PATH: "",
				},
				fetch: async () => new Response(null, { status: 200 }),
				commandRunner: () => ({
					status: 0,
					stdout: "gh version 2.95.0 (2026-01-01)\n",
					stderr: "",
				}),
				writeProbe: (directory) => {
					probedDirectories.push(directory);
					if (directory === defaultConfig) {
						throw Object.assign(new Error("permission denied"), {
							code: "EACCES",
						});
					}
				},
			});
			const skillChecks = checks.filter(({ id }) =>
				id.startsWith("skills-dir-"),
			);
			assert.equal(skillChecks.length, 1);
			assert.equal(skillChecks[0].status, "pass");
			assert.ok(
				skillChecks[0].detail.includes(join(configOverride, "skills")),
				skillChecks[0].detail,
			);
			assert.ok(!probedDirectories.includes(defaultConfig));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("skips installation checks and downloads for an installed Modeler", async () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-setup-installed-modeler-"));
		const bin = join(root, "bin");
		const installations = [
			{
				platform: "linux",
				arch: "x64",
				path: join(bin, "camunda-modeler"),
				env: { PATH: bin },
			},
			{
				platform: "darwin",
				arch: "arm64",
				path: join(root, "Applications", "Camunda Modeler.app"),
				env: { PATH: "" },
			},
			{
				platform: "win32",
				arch: "x64",
				env: { LOCALAPPDATA: join(root, "local"), PATH: "" },
			},
		] as const;
		try {
			for (const installation of installations) {
				if ("path" in installation) {
					mkdirSync(dirname(installation.path), { recursive: true });
					if (installation.platform === "darwin") {
						mkdirSync(installation.path);
					} else {
						writeFileSync(installation.path, "");
						if (installation.platform === "linux") {
							chmodSync(installation.path, 0o755);
						}
					}
				}

				const requestedHosts: string[] = [];
				const checkedCommands: string[] = [];
				const checks = await checkSetupEnvironment({
					selected: new Set<SetupComponentId>(["modeler"]),
					cwd: root,
					dataDir: join(root, "data"),
					modelerDataDir: join(root, "modeler-data"),
					platform: installation.platform,
					arch: installation.arch,
					home: root,
					env: {
						HOME: root,
						USERPROFILE: root,
						...installation.env,
					},
					fetch: async (url: string) => {
						requestedHosts.push(url);
						return new Response(null, { status: 200 });
					},
					commandRunner: (command, args) => {
						checkedCommands.push(`${command} ${args.join(" ")}`);
						return command === "winget"
							? {
									status: 0,
									stdout: args[0] === "--version" ? "v1.11.400\n" : "",
									stderr: "",
								}
							: { status: 127, stdout: "", stderr: "" };
					},
				});

				assert.equal(
					checks.find(({ id }) => id === "modeler-download-host"),
					undefined,
					`${installation.platform} should not check the download host`,
				);
				assert.deepEqual(requestedHosts, []);
				assert.deepEqual(
					checkedCommands,
					installation.platform === "win32"
						? [
								"winget --version",
								"winget list --id Camunda.Modeler --exact --source winget",
							]
						: [],
				);
				assert.ok(
					!checks.some(({ id }) =>
						[
							"homebrew",
							"modeler-install-dir",
							"modeler-system-install-dir",
							"modeler-user-install-dir",
							"sudo",
							"winget",
						].includes(id),
					),
				);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("checks the macOS install destination when Homebrew is available", async () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-setup-homebrew-modeler-"));
		const checkedCommands: string[] = [];
		try {
			const checks = await checkSetupEnvironment({
				selected: new Set<SetupComponentId>(["modeler"]),
				cwd: root,
				dataDir: join(root, "data"),
				modelerDataDir: join(root, "modeler-data"),
				platform: "darwin",
				arch: "arm64",
				home: root,
				env: { HOME: root, PATH: "" },
				modelerInstalled: false,
				writeProbe: (directory) => {
					if (directory === "/" || directory === "/Applications") {
						throw Object.assign(new Error("permission denied"), {
							code: "EACCES",
						});
					}
				},
				fetch: async () => new Response(null, { status: 200 }),
				commandRunner: (command, args) => {
					checkedCommands.push(`${command} ${args.join(" ")}`);
					return args[0] === "list"
						? { status: 1, stdout: "", stderr: "" }
						: { status: 0, stdout: "Homebrew 5.0.0\n", stderr: "" };
				},
			});
			const destination = checks.find(
				({ id }) => id === "modeler-system-install-dir",
			);
			assert.ok(destination, "expected the /Applications write check");
			assert.equal(destination.status, "fail");
			assert.ok(
				destination.detail.includes("/Applications"),
				destination.detail,
			);
			assert.deepEqual(checkedCommands, ["brew --version"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("checks the blueprint destination instead of only the working directory", async () => {
		const root = mkdtempSync(
			join(tmpdir(), "c8ctl-setup-blueprint-destination-"),
		);
		const destination = join(root, "rocket-launch");
		mkdirSync(destination);
		try {
			const checks = await checkSetupEnvironment({
				selected: new Set<SetupComponentId>(["blueprint"]),
				cwd: root,
				dataDir: join(root, "data"),
				modelerDataDir: join(root, "modeler-data"),
				writeProbe: (directory) => {
					if (directory === destination) {
						throw Object.assign(new Error("permission denied"), {
							code: "EACCES",
						});
					}
				},
				fetch: async () => new Response(null, { status: 200 }),
			});
			const check = checks.find(({ id }) => id === "blueprint-directory");
			assert.ok(check, "expected a blueprint destination check");
			assert.equal(check.status, "fail");
			assert.ok(check.detail.includes(destination), check.detail);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("checks the resolved target parent for symlinked MCP configs", async () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-setup-mcp-symlink-"));
		const home = join(root, "home");
		const targetDirectory = join(root, "mcp-target");
		const config = join(home, ".claude.json");
		const target = join(targetDirectory, "claude.json");
		mkdirSync(home, { recursive: true });
		mkdirSync(targetDirectory);
		writeFileSync(target, "{}\n");
		symlinkSync(target, config, "file");
		try {
			const checks = await checkSetupEnvironment({
				selected: new Set<SetupComponentId>(["cluster-mcp"]),
				cwd: root,
				dataDir: join(root, "data"),
				modelerDataDir: join(root, "modeler-data"),
				home,
				env: { HOME: home, USERPROFILE: home, PATH: "" },
				writeProbe: (directory) => {
					if (directory === targetDirectory) {
						throw Object.assign(new Error("permission denied"), {
							code: "EACCES",
						});
					}
				},
			});
			const check = checks.find(({ id }) => id === "mcp-config-claude-code");
			assert.ok(check, "expected a Claude Code config check");
			assert.equal(check.status, "fail");
			assert.ok(check.detail.includes(targetDirectory), check.detail);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("reports MCP config symlink resolution failures", async () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-setup-mcp-broken-symlink-"));
		const home = join(root, "home");
		const config = join(home, ".claude.json");
		mkdirSync(join(home, ".claude"), { recursive: true });
		symlinkSync(join(root, "missing-config.json"), config, "file");
		try {
			const checks = await checkSetupEnvironment({
				selected: new Set<SetupComponentId>(["cluster-mcp"]),
				cwd: root,
				dataDir: join(root, "data"),
				modelerDataDir: join(root, "modeler-data"),
				home,
				env: { HOME: home, USERPROFILE: home, PATH: "" },
			});
			const check = checks.find(({ id }) => id === "mcp-config-claude-code");
			assert.ok(check, "expected a Claude Code config check");
			assert.equal(check.status, "fail");
			assert.match(check.detail, /ENOENT|ENOTDIR/);
			assert.ok(check.detail.includes(config), check.detail);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("reports each selected unwritable destination with its path and fix", async () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-setup-unwritable-"));
		const cacheFile = join(root, "cache-file");
		const blueprintFile = join(root, "blueprint-file");
		const dataFile = join(root, "data-file");
		const modelerFile = join(root, "modeler-file");
		const configFile = join(root, "config-file");
		for (const path of [
			cacheFile,
			blueprintFile,
			dataFile,
			modelerFile,
			configFile,
		]) {
			writeFileSync(path, "");
		}
		try {
			const checks = await checkSetupEnvironment({
				selected: new Set<SetupComponentId>([
					"cluster",
					"modeler",
					"blueprint",
					"skills",
					"cluster-mcp",
				]),
				cwd: blueprintFile,
				dataDir: dataFile,
				modelerDataDir: modelerFile,
				home: root,
				env: {
					HOME: root,
					USERPROFILE: root,
					CLAUDE_CONFIG_DIR: configFile,
					C8RUN_CACHE_DIR: cacheFile,
					PATH: "",
				},
				fetch: async () => new Response(null, { status: 200 }),
				commandRunner: (command) => ({
					status: 0,
					stdout:
						command === "gh" ? "gh version 2.95.0 (2026-01-01)\n" : "4.0.0\n",
					stderr: "",
				}),
			});
			const failures = new Map(
				checks
					.filter(({ status }) => status !== "pass")
					.map((check) => [check.id, check]),
			);
			for (const [id, path, fix] of [
				["c8run-cache", cacheFile, /C8RUN_CACHE_DIR/],
				["blueprint-directory", blueprintFile, /working directory/],
				["c8ctl-data-dir", dataFile, /C8CTL_DATA_DIR/],
				["modeler-data-dir", modelerFile, /C8CTL_MODELER_DIR/],
				["mcp-config-claude-code", configFile, /configuration directory/],
			] as const) {
				const failure = failures.get(id);
				assert.ok(failure, `expected ${id} to fail`);
				assert.ok(failure.detail.includes(path), failure.detail);
				assert.match(failure.fix ?? "", fix);
			}
			const skillsFailure = checks.find(
				({ id, status }) => id.startsWith("skills-dir-") && status !== "pass",
			);
			assert.ok(skillsFailure, "expected the configured skills path to fail");
			assert.ok(
				skillsFailure.detail.includes(configFile),
				skillsFailure.detail,
			);
			assert.match(skillsFailure.fix ?? "", /skills directory/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("formatPrerequisiteFailures()", () => {
	test("lists only the failed checks, then the manual setup links", async () => {
		const { fetch } = stubFetch(async () => {
			throw connectionError("ENOTFOUND");
		});
		const results = await checkPrerequisites({
			version: "24.20.0",
			platform: "freebsd",
			arch: "x64",
			fetch,
			env: {},
		});
		const text = formatPrerequisiteFailures(results);
		assert.doesNotMatch(text, /Node\.js version/);
		assert.match(text, /freebsd/);
		assert.match(text, /downloads\.camunda\.cloud/);
		for (const link of MANUAL_SETUP_LINKS) {
			assert.ok(text.includes(link.url), `missing ${link.url}`);
		}
	});

	test("manual setup links point at docs.camunda.io pages", () => {
		for (const link of MANUAL_SETUP_LINKS) {
			assert.match(link.url, /^https:\/\/docs\.camunda\.io\/docs\/.+\/$/);
		}
	});
});
