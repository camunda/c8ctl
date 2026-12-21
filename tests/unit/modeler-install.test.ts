import assert from "node:assert";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
	assertModelerArchiveName,
	assertModelerLinuxReleaseName,
	assertModelerVersion,
	isNewerModelerVersion,
	latestStableModelerVersion,
	modelerLinuxArchiveName,
	modelerLinuxReleaseName,
	modelerMacArchiveName,
	renderDownloadProgress,
	safePathInside,
	safeRegularFileInside,
	safeReleaseFileInside,
} from "../../default-plugins/modeler/helpers.ts";
import { parseSetupProgressLine } from "../../default-plugins/shared/setup-progress.ts";
import { c8WithOptions, parseJson } from "../utils/cli.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";
import { pollUntilValue } from "../utils/polling.ts";
import type { SpawnResult } from "../utils/spawn.ts";

const MODELER_BUNDLE = "Camunda Modeler.app";
const MODELER_EXECUTABLE = "Camunda Modeler.exe";
const MB = 1_048_576;
const PROGRESS_COLUMNS = 60;
const isMac = process.platform === "darwin";
const isWindows = process.platform === "win32";
const isLinux = process.platform === "linux";

function setupProgressEvents(stderr: string) {
	return stderr
		.split(/\r?\n/)
		.map(parseSetupProgressLine)
		.filter((event) => event !== null);
}

function progressPayload(): Buffer {
	const payload = Buffer.alloc(1_000_000);
	let state = 0x9e3779b9;
	for (let index = 0; index < payload.length; index += 1) {
		state = (1_664_525 * state + 1_013_904_223) >>> 0;
		payload[index] = state >>> 24;
	}
	return payload;
}

const STALLED_RELEASE_INDEX = `
		if (process.env.STALL_RELEASE_INDEX === "1") {
			return new Response(new ReadableStream({
				start(controller) {
					const keepAlive = setInterval(() => {}, 1000);
					const stop = () => {
						clearInterval(keepAlive);
						controller.error(new Error("Stalled release-index fixture stopped"));
					};
					init.signal.addEventListener("abort", stop, { once: true });
					// Observe cancellation after the installer handler, then release even a broken request.
					for (const signal of ["SIGINT", "SIGTERM"]) {
						process.once(signal, () => {
							fs.writeFileSync(process.env.INDEX_ABORT_FILE, String(init.signal.aborted));
							if (process.env.PAUSE_AFTER_SIGNAL_DIR) {
								const pauseDir = process.env.PAUSE_AFTER_SIGNAL_DIR;
								fs.writeFileSync(pauseDir + "/ready", String(process.pid));
								const signals = new Int32Array(new SharedArrayBuffer(4));
								while (!fs.existsSync(pauseDir + "/go")) {
									Atomics.wait(signals, 0, 0, 25);
								}
							}
							if (!init.signal.aborted) stop();
						});
					}
					fs.writeFileSync(process.env.DOWNLOAD_PID_FILE + ".tmp", String(process.pid));
					fs.renameSync(process.env.DOWNLOAD_PID_FILE + ".tmp", process.env.DOWNLOAD_PID_FILE);
				},
			}));
		}
`;

/**
 * Loaded into the CLI subprocess: maps /Applications to APPLICATIONS_ROOT
 * (optionally read-only), records Launch Services registrations in TOOL_LOG,
 * renders progress as if on a TTY, and serves a fake release index and archive.
 */
const PRELOAD = `
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const LOCK_PREFIX = "/tmp/c8ctl-modeler-lifecycle.lock";
const remap = (path) => {
	const value = String(path);
	if (value.startsWith(LOCK_PREFIX)) {
		return process.env.LIFECYCLE_LOCK_ROOT + value.slice(LOCK_PREFIX.length);
	}
	return value === "/Applications" || value.startsWith("/Applications/")
		? process.env.APPLICATIONS_ROOT + value.slice("/Applications".length)
		: path;
};
const {
	accessSync,
	existsSync,
	linkSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} = fs;
fs.existsSync = (path) => existsSync(remap(path));
fs.linkSync = (target, path) => linkSync(remap(target), remap(path));
fs.mkdtempSync = (prefix, options) => mkdtempSync(remap(prefix), options);
fs.readFileSync = (path, ...args) => readFileSync(remap(path), ...args);
fs.realpathSync = (path, ...args) => realpathSync(remap(path), ...args);
fs.renameSync = (from, to) => {
	if (
		process.env.FAIL_APP_RENAME === "1" &&
		remap(to) === process.env.APPLICATIONS_ROOT + "/Camunda Modeler.app"
	) {
		throw new Error("simulated bundle replacement failure");
	}
	return renameSync(remap(from), remap(to));
};
fs.rmSync = (path, options) => rmSync(remap(path), options);
fs.unlinkSync = (path) => unlinkSync(remap(path));
fs.writeFileSync = (path, ...args) => writeFileSync(remap(path), ...args);
fs.accessSync = (path, mode) => {
	if (process.env.APPLICATIONS_READONLY === "1" && String(path) === "/Applications") {
		throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
	}
	return accessSync(remap(path), mode);
};
const { spawnSync } = childProcess;
childProcess.spawnSync = (command, args, options) => {
	if (String(command).endsWith("/lsregister")) {
		fs.appendFileSync(process.env.TOOL_LOG, "lsregister " + args.join(" ") + "\\n");
		return { status: 0 };
	}
	return spawnSync(command, args, options);
};
syncBuiltinESMExports();

Object.defineProperty(process.stderr, "isTTY", { value: true });
Object.defineProperty(process.stderr, "columns", { value: ${PROGRESS_COLUMNS} });
const officialReleaseUrl = "https://downloads.camunda.cloud/release/camunda-modeler/";
const releaseUrl =
	(process.env.C8CTL_MODELER_DOWNLOAD_URL || officialReleaseUrl).replace(/\\/+$/, "") + "/";
const { fetch } = globalThis;
const releaseVersion = process.env.MODELER_RELEASE_VERSION || "5.52.0";
let indexFailures = Number(process.env.INDEX_FAILURES || 0);
globalThis.fetch = async (input, init) => {
	const url = String(input);
	if (url === releaseUrl || url === officialReleaseUrl) {
		if (process.env.INDEX_TLS_ERROR === "1") {
			const cause = Object.assign(new Error("simulated certificate failure"), {
				code: "CERT_HAS_EXPIRED",
			});
			throw new TypeError("fetch failed", { cause });
		}
		if (indexFailures > 0) {
			indexFailures -= 1;
			return new Response("transiently unavailable", { status: 503 });
		}
		if (
			process.env.MODELER_MIRROR_ONLY === "1" &&
			releaseUrl !== officialReleaseUrl &&
			url === officialReleaseUrl
		) {
			return new Response("official release index unavailable", { status: 503 });
		}
${STALLED_RELEASE_INDEX}
		return new Response('<a href="' + releaseVersion + '/">' + releaseVersion + '/</a><a href="nightly/">nightly/</a>');
	}
	if (process.env.DOWNLOAD_TLS_ERROR === "1") {
		const cause = Object.assign(new Error("simulated certificate failure"), {
			code: "CERT_HAS_EXPIRED",
		});
		throw new TypeError("fetch failed", { cause });
	}
	if (url.startsWith(releaseUrl + releaseVersion + "/")) {
		if (process.env.STALL_DOWNLOAD === "1") {
			fs.writeFileSync(process.env.DOWNLOAD_PID_FILE, String(process.pid));
			let abort;
			return new Response(new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("partial archive"));
					abort = () =>
						controller.error(new Error("simulated interrupted Modeler download"));
					if (init?.signal?.aborted) {
						abort();
					} else {
						init?.signal?.addEventListener("abort", abort, { once: true });
					}
				},
				cancel() {
					if (abort) init?.signal?.removeEventListener("abort", abort);
				},
			}));
		}
		if (process.env.MODELER_PROGRESS_DELAY === "1") {
			const body = new ReadableStream({
				start(controller) {
					setTimeout(() => {
						controller.enqueue(new TextEncoder().encode("arc"));
						setTimeout(() => {
							controller.enqueue(new TextEncoder().encode("hive"));
							controller.close();
						}, 150);
					}, 150);
				},
			});
			return new Response(body, { headers: { "content-length": "7" } });
		}
		const headers = new Headers(init?.headers);
		const range = headers.get("range");
		const ifRange = headers.get("if-range");
		const etag = '"camunda-modeler-test-1"';
		const archive = new TextEncoder().encode("archive");
		if (process.env.DOWNLOAD_REQUESTS_FILE) {
			fs.appendFileSync(
				process.env.DOWNLOAD_REQUESTS_FILE,
				JSON.stringify({ range, ifRange }) + "\\n",
			);
		}
		const start = range ? Number(/^bytes=(\\d+)-$/.exec(range)?.[1]) : 0;
		if (
			process.env.DOWNLOAD_DROP === "1" &&
			(!range || ifRange === etag)
		) {
			const chunk = archive.subarray(start, Math.min(start + 1, archive.length));
			let dropTimer;
			return new Response(new ReadableStream({
				start(controller) {
					controller.enqueue(chunk);
					dropTimer = setTimeout(
						() => controller.error(new Error("simulated dropped Modeler download")),
						10,
					);
				},
				cancel() {
					clearTimeout(dropTimer);
				},
			}), {
				status: start === 0 ? 200 : 206,
				headers: {
					"content-length": String(archive.length - start),
					...(start === 0
						? {}
						: { "content-range": \`bytes \${start}-\${archive.length - 1}/\${archive.length}\` }),
					etag,
				},
			});
		}
		if (range && ifRange === etag) {
			return new Response(archive.subarray(start), {
				status: 206,
				headers: {
					"content-length": String(archive.length - start),
					"content-range": \`bytes \${start}-\${archive.length - 1}/\${archive.length}\`,
					etag,
				},
			});
		}
		return new Response(archive, {
			headers: { "content-length": String(archive.length), etag },
		});
	}
	return fetch(input, init);
};
`;

/**
 * Loaded into the CLI subprocess on Windows: stands in for winget, reg and
 * PowerShell and records their calls in TOOL_LOG. WINGET=missing|installed|
 * failing selects the winget state; an install creates the executable under
 * --location, and the shortcut script writes its target into the shortcut.
 */
const WINDOWS_PRELOAD = `
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const { spawnSync } = childProcess;
childProcess.spawnSync = (command, args, options) => {
	if (!["winget", "reg", "powershell"].includes(command)) {
		return spawnSync(command, args, options);
	}
	fs.appendFileSync(process.env.TOOL_LOG, [command, ...args].join(" ") + "\\n");
	const winget = process.env.WINGET;
	if (
		command === "winget" &&
		args[0] === process.env.WINGET_TIMEOUT_COMMAND &&
		typeof options.timeout === "number" &&
		options.timeout > 0
	) {
		return {
			error: Object.assign(new Error("spawnSync winget ETIMEDOUT"), {
				code: "ETIMEDOUT",
			}),
		};
	}
	if (command === "winget" && winget === "missing") {
		return { error: Object.assign(new Error("spawnSync winget ENOENT"), { code: "ENOENT" }) };
	}
	if (command === "winget" && args[0] === "list") {
		if (args.includes("--upgrade-available")) {
			const upgradeAvailable =
				winget === "installed" && process.env.WINGET_UPGRADE === "available";
			return {
				status: upgradeAvailable || winget === "installed" ? 0 : 0x8a150014,
				stdout: upgradeAvailable
					? "Camunda Modeler Camunda.Modeler 5.51.0 5.52.0\\n"
					: "",
			};
		}
		return { status: winget === "installed" ? 0 : 0x8a150014 };
	}
	if (command === "winget" && args[0] === "upgrade") {
		return { status: 0 };
	}
	if (command === "winget" && args[0] === "uninstall") {
		fs.rmSync(
			join(process.env.LOCALAPPDATA, "Programs", "Camunda Modeler"),
			{ recursive: true, force: true },
		);
		return { status: 0 };
	}
	if (command === "winget" && args[0] === "install") {
		const chatter = process.env.TOOL_CHATTER === "1";
		const stdout = chatter ? "winget routine stdout\\n" : "";
		const stderr = chatter ? "winget routine stderr\\n" : "";
		if (stdout && options.stdio[1] !== "pipe") process.stderr.write(stdout);
		if (stderr && options.stdio[2] !== "pipe") process.stderr.write(stderr);
		if (winget === "failing") return { status: 0x8a150010, stdout, stderr };
		const location = args[args.indexOf("--location") + 1];
		fs.mkdirSync(location, { recursive: true });
		fs.writeFileSync(join(location, "Camunda Modeler.exe"), "");
		return { status: 0, stdout, stderr };
	}
	if (command === "powershell") {
		const script = String(args[args.length - 1] ?? "");
		if (script.includes("Remove-Item")) {
			fs.rmSync(options.env.C8CTL_SHORTCUT, { force: true });
		} else if (script.includes("CreateShortcut")) {
			fs.writeFileSync(options.env.C8CTL_SHORTCUT, options.env.C8CTL_TARGET);
		}
	}
	return { status: 0 };
};
Object.defineProperty(process, "platform", { value: "win32" });
syncBuiltinESMExports();
`;

/**
 * Loaded into the CLI subprocess on Linux: maps /usr/bin and /bin filesystem
 * lookups into temp roots, runs root commands without sudo and records them in
 * TOOL_LOG (FAIL_AT=<tool> makes that tool fail), fakes the user id and
 * architecture, and serves ARCHIVE as the 5.52.0 release
 * (FAIL_RELEASE_INDEX=1 makes the release index unavailable).
 */
const LINUX_PRELOAD = `
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const remapUsrBin = (path) =>
	String(path) === "/usr/bin" || String(path).startsWith("/usr/bin/")
		? process.env.USR_BIN_ROOT + String(path).slice("/usr/bin".length)
		: path;
// The lifecycle locks are system-wide in production; sandbox them so the
// fixtures never touch a real lock held by a live Modeler operation.
const LOCK_PREFIX = "/tmp/c8ctl-modeler-lifecycle.lock";
const remapFilesystemPath = (path) =>
	String(path).startsWith(LOCK_PREFIX)
		? process.env.LIFECYCLE_LOCK_ROOT + String(path).slice(LOCK_PREFIX.length)
		: String(path) === "/bin" || String(path).startsWith("/bin/")
			? process.env.BIN_ROOT + String(path).slice("/bin".length)
			: remapUsrBin(path);
const {
	accessSync,
	existsSync,
	linkSync,
	lstatSync,
	readFileSync,
	readlinkSync,
	statSync,
	unlinkSync,
	writeFileSync,
} = fs;
fs.accessSync = (path, mode) => accessSync(remapFilesystemPath(path), mode);
fs.existsSync = (path) => existsSync(remapFilesystemPath(path));
fs.lstatSync = (path, options) => lstatSync(remapFilesystemPath(path), options);
fs.readFileSync = (path, ...args) =>
	readFileSync(remapFilesystemPath(path), ...args);
fs.readlinkSync = (path, ...args) =>
	readlinkSync(remapFilesystemPath(path), ...args);
fs.statSync = (path, options) => statSync(remapFilesystemPath(path), options);
fs.unlinkSync = (path) => unlinkSync(remapFilesystemPath(path));
fs.writeFileSync = (path, ...args) =>
	writeFileSync(remapFilesystemPath(path), ...args);
fs.linkSync = (target, path) => {
	const mappedPath = remapFilesystemPath(path);
	// Test hook: pause an acquisition after the owner record is staged but
	// before it is published, so a concurrent run's behaviour is observable.
	if (
		process.env.PAUSE_BEFORE_LOCK_LINK &&
		mappedPath === process.env.LIFECYCLE_LOCK_ROOT
	) {
		writeFileSync(
			process.env.PAUSE_BEFORE_LOCK_LINK + "/ready",
			String(process.pid),
		);
		const signals = new Int32Array(new SharedArrayBuffer(4));
		while (!existsSync(process.env.PAUSE_BEFORE_LOCK_LINK + "/go")) {
			Atomics.wait(signals, 0, 0, 25);
		}
	}
	return linkSync(remapFilesystemPath(target), mappedPath);
};
const { spawnSync } = childProcess;
let archiveReadCompleted = false;
let signalSent = false;
childProcess.spawnSync = (command, args, options) => {
	if (
		command === "tar" &&
		process.env.SIGNAL_AFTER_ARCHIVE_IO &&
		archiveReadCompleted &&
		!signalSent
	) {
		signalSent = true;
		process.kill(process.pid, process.env.SIGNAL_AFTER_ARCHIVE_IO);
	}
	const desktopRegistration =
		command === "/bin/bash" && String(args.at(-1)).startsWith("/usr/bin/");
	if (
		!["sudo", "true", "rm", "tar", "chmod", "ln", "mv"].includes(command) &&
		!command.startsWith("/usr/bin/") &&
		!desktopRegistration
	) {
		return spawnSync(command, args, options);
	}
	fs.appendFileSync(process.env.TOOL_LOG, [command, ...args].join(" ") + "\\n");
	const [real, ...rest] = (command === "sudo" ? args : [command, ...args]).map(
		remapUsrBin,
	);
	if (process.env.TOOL_CHATTER === "1" && !desktopRegistration && options.stdio[1] !== "pipe") {
		process.stderr.write("root tool chatter\\n");
	}
	if (real === process.env.FAIL_AT) return { status: 1 };
	// A sandboxed host (e.g. macOS sandbox-exec) may refuse to set a setuid
	// bit, so the stub never asks for one: TOOL_LOG keeps the requested
	// \`chmod -- 4755 …/chrome-sandbox\` for the tests to assert, and the file
	// gets the same mode without the setuid bit.
	const stubbed =
		real === "chmod" ? rest.map((arg) => (arg === "4755" ? "0755" : arg)) : rest;
	return spawnSync(real, stubbed, options);
};
syncBuiltinESMExports();

Object.defineProperty(process, "platform", { value: "linux" });
process.getuid = () => Number(process.env.FAKE_UID);
Object.defineProperty(process, "arch", { value: process.env.FAKE_ARCH });
if (process.env.UNSET_PATH === "1") delete process.env.PATH;
const releaseUrl = "https://downloads.camunda.cloud/release/camunda-modeler/";
const releaseVersion = process.env.MODELER_RELEASE_VERSION || "5.52.0";
globalThis.fetch = async (input, init) => {
	const url = String(input);
	if (url === releaseUrl) {
${STALLED_RELEASE_INDEX}
		if (process.env.FAIL_RELEASE_INDEX === "1") {
			return new Response("unavailable", { status: 503 });
		}
		return new Response('<a href="' + releaseVersion + '/">' + releaseVersion + '/</a>');
	}
	if (
		url !==
		releaseUrl +
			releaseVersion +
			"/camunda-modeler-" +
			releaseVersion +
			"-linux-x64.tar.gz"
	) {
		return new Response("not found", { status: 404 });
	}
	const archive = process.env.SIGNAL_AFTER_ARCHIVE_IO
		? await fs.promises.readFile(process.env.ARCHIVE)
		: fs.readFileSync(process.env.ARCHIVE);
	archiveReadCompleted = process.env.SIGNAL_AFTER_ARCHIVE_IO !== undefined;
	if (process.env.MODELER_PROGRESS_CHUNKS === "1") {
		const midpoint = Math.floor(archive.length / 2);
		const body = new ReadableStream({
			start(controller) {
				setTimeout(() => {
					controller.enqueue(archive.subarray(0, midpoint));
					setTimeout(() => {
						controller.enqueue(archive.subarray(midpoint));
						controller.close();
					}, 150);
				}, 150);
			},
		});
		return new Response(body, {
			headers: { "content-length": String(archive.length) },
		});
	}
	return new Response(archive);
};
`;

function readToolLog(toolLog: string): string[] {
	return existsSync(toolLog)
		? readFileSync(toolLog, "utf-8").trim().split("\n")
		: [];
}

function createSandbox() {
	const home = mkdtempSync(join(tmpdir(), "c8ctl-modeler-test-"));
	const binDir = join(home, "bin");
	const applicationsRoot = join(home, "applications-root");
	const toolLog = join(home, "tools.log");
	const lockPath = join(home, "lifecycle.lock");
	const preload = join(home, "preload.mjs");
	mkdirSync(binDir);
	mkdirSync(applicationsRoot);
	// PATH below hides Homebrew, but the CLI subprocess still needs node.
	symlinkSync(process.execPath, join(binDir, "node"));
	writeFileSync(preload, PRELOAD);

	const runModeler = (
		action: string,
		env: Record<string, string> = {},
		...args: string[]
	) =>
		c8WithOptions(
			{
				nodeArgs: ["--import", preload],
				env: {
					PATH: [binDir, "/usr/bin", "/bin"].join(delimiter),
					HOME: home,
					APPLICATIONS_ROOT: applicationsRoot,
					LIFECYCLE_LOCK_ROOT: lockPath,
					TOOL_LOG: toolLog,
					C8CTL_DATA_DIR: join(home, "data"),
					C8CTL_OUTPUT_MODE: "text",
					...env,
				},
			},
			"modeler",
			action,
			...args,
		);

	return {
		home,
		applicationsRoot,
		lockPath,
		/** Put a fake command on PATH that records its arguments, then runs `body`. */
		fakeTool(name: string, body: string): void {
			const path = join(binDir, name);
			writeFileSync(
				path,
				`#!/bin/sh
printf '${name} %s\\n' "$*" >> "$TOOL_LOG"
if [ "$TOOL_CHATTER" = "1" ]; then
  printf '${name} routine stdout\\n'
  printf '${name} routine stderr\\n' >&2
fi
${body}
`,
			);
			chmodSync(path, 0o755);
		},
		toolCalls(): string[] {
			return readToolLog(toolLog);
		},
		resetToolCalls(): void {
			rmSync(toolLog, { force: true });
		},
		install: (env: Record<string, string> = {}, ...args: string[]) =>
			runModeler("install", env, ...args),
		update: (env: Record<string, string> = {}, ...args: string[]) =>
			runModeler("update", env, ...args),
		uninstall: (env: Record<string, string> = {}, ...args: string[]) =>
			runModeler("uninstall", env, ...args),
		runAction: (
			action: string,
			env: Record<string, string> = {},
			...args: string[]
		) => runModeler(action, env, ...args),
		cleanup(): void {
			rmSync(home, { recursive: true, force: true });
		},
	};
}

/** Fake `ditto` and `codesign`; FAIL_AT=extract|verify makes that step fail. */
function fakeReleaseTools(sandbox: ReturnType<typeof createSandbox>): void {
	sandbox.fakeTool(
		"ditto",
		[
			'app="$4/Camunda Modeler.app"',
			'/bin/mkdir -p "$app/Contents"',
			'if [ "$FAIL_AT" = extract ]; then exit 1; fi',
			`printf 'CFBundleDocumentTypes bpmn\\n<plist><dict><key>CFBundleShortVersionString</key><string>%s</string></dict></plist>' "\${MODEL_VERSION:-5.52.0}" > "$app/Contents/Info.plist"`,
		].join("\n"),
	);
	sandbox.fakeTool("codesign", 'if [ "$FAIL_AT" = verify ]; then exit 3; fi');
}

function writeMacApp(appPath: string, version: string): void {
	mkdirSync(join(appPath, "Contents"), { recursive: true });
	writeFileSync(
		join(appPath, "Contents", "Info.plist"),
		`<plist><dict><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`,
	);
}

/** Points %LOCALAPPDATA% and %APPDATA% into a temp dir with faked Windows tools. */
function createWindowsSandbox() {
	const home = mkdtempSync(join(tmpdir(), "c8ctl-modeler-test-"));
	const localAppData = join(home, "AppData", "Local");
	const appData = join(home, "AppData", "Roaming");
	const startMenu = join(appData, "Microsoft", "Windows", "Start Menu");
	const toolLog = join(home, "tools.log");
	const preload = join(home, "preload.mjs");
	mkdirSync(join(startMenu, "Programs"), { recursive: true });
	writeFileSync(preload, WINDOWS_PRELOAD);

	const runModeler = (
		action: string,
		env: Record<string, string> = {},
		...args: string[]
	) =>
		c8WithOptions(
			{
				nodeArgs: ["--import", pathToFileURL(preload).href],
				env: {
					LOCALAPPDATA: localAppData,
					APPDATA: appData,
					TOOL_LOG: toolLog,
					C8CTL_DATA_DIR: join(home, "data"),
					C8CTL_OUTPUT_MODE: "text",
					...env,
				},
			},
			"modeler",
			action,
			...args,
		);

	return {
		installDir: join(localAppData, "Programs", "Camunda Modeler"),
		shortcut: join(startMenu, "Programs", "Camunda Modeler.lnk"),
		toolCalls: (): string[] => readToolLog(toolLog),
		resetToolCalls: (): void => rmSync(toolLog, { force: true }),
		install: (env: Record<string, string> = {}, ...args: string[]) =>
			runModeler("install", env, ...args),
		update: (env: Record<string, string> = {}, ...args: string[]) =>
			runModeler("update", env, ...args),
		uninstall: (env: Record<string, string> = {}, ...args: string[]) =>
			runModeler("uninstall", env, ...args),
		cleanup: (): void => rmSync(home, { recursive: true, force: true }),
	};
}

/** Maps /usr/bin and /bin into temp dirs, and builds a stub 5.52.0 archive. */
function createLinuxSandbox() {
	const home = mkdtempSync(join(tmpdir(), "c8ctl-modeler-test-"));
	const binDir = join(home, "bin");
	const binRoot = join(home, "bin-root");
	const usrBin = join(home, "usr-bin");
	const lockRoot = join(home, "lifecycle.lock");
	const release = join(home, "release", "camunda-modeler-5.52.0-linux-x64");
	const archive = join(home, "release.tar.gz");
	const toolLog = join(home, "tools.log");
	const preload = join(home, "preload.mjs");
	mkdirSync(binDir);
	mkdirSync(binRoot);
	mkdirSync(usrBin);
	mkdirSync(join(release, "support"), { recursive: true });
	symlinkSync(process.execPath, join(binDir, "node"));
	for (const command of ["chmod", "ln", "mv", "rm"]) {
		symlinkSync(`/bin/${command}`, join(binDir, command));
	}
	for (const file of [
		"camunda-modeler",
		"chrome-sandbox",
		"support/xdg_register.sh",
		"support/xdg_unregister.sh",
	]) {
		const script =
			file === "support/xdg_register.sh"
				? `#!/bin/bash
if [ "$TOOL_CHATTER" = "1" ]; then
	echo "registration routine stdout"
	echo "registration routine stderr" >&2
fi
if [ "$FAIL_AT" = "register" ]; then exit 1; fi
exit 0
`
				: file === "support/xdg_unregister.sh"
					? `#!/bin/bash
if [ "$FAIL_AT" = "unregister" ]; then exit 1; fi
exit 0
`
					: "#!/bin/sh\n";
		writeFileSync(join(release, file), script, { mode: 0o755 });
	}
	execFileSync("tar", [
		"-czf",
		archive,
		"-C",
		dirname(release),
		basename(release),
	]);
	writeFileSync(preload, LINUX_PRELOAD);

	const runModeler = ({
		cwd,
		env = {},
		action,
		args,
	}: {
		cwd?: string;
		env?: Record<string, string | undefined>;
		action: string;
		args: string[];
	}) =>
		c8WithOptions(
			{
				nodeArgs: ["--import", preload],
				env: {
					PATH: [binDir, "/usr/bin", "/bin"].join(delimiter),
					BIN_ROOT: binRoot,
					USR_BIN_ROOT: usrBin,
					LIFECYCLE_LOCK_ROOT: lockRoot,
					TOOL_LOG: toolLog,
					ARCHIVE: archive,
					FAKE_UID: "1000",
					FAKE_ARCH: "x64",
					C8CTL_DATA_DIR: join(home, "data"),
					C8CTL_OUTPUT_MODE: "text",
					...env,
				},
				...(cwd === undefined ? {} : { cwd }),
			},
			"modeler",
			action,
			...args,
		);

	return {
		home,
		archive,
		release,
		binDir,
		binRoot,
		usrBin,
		lockPath: lockRoot,
		reclaimLockPath: `${lockRoot}.reclaim`,
		fakeTool: (name: string): void =>
			writeFileSync(join(binDir, name), "#!/bin/sh\n", { mode: 0o755 }),
		toolCalls: (): string[] => readToolLog(toolLog),
		resetToolCalls: (): void => rmSync(toolLog, { force: true }),
		install: (env: Record<string, string> = {}, ...args: string[]) =>
			runModeler({ action: "install", env, args }),
		update: (env: Record<string, string> = {}, ...args: string[]) =>
			runModeler({ action: "update", env, args }),
		uninstall: (env: Record<string, string> = {}, ...args: string[]) =>
			runModeler({ action: "uninstall", env, args }),
		installFrom: (
			cwd: string,
			env: Record<string, string | undefined> = {},
			...args: string[]
		) => runModeler({ action: "install", cwd, env, args }),
		cleanup: (): void => rmSync(home, { recursive: true, force: true }),
	};
}

function addLinuxInstall(
	sandbox: ReturnType<typeof createLinuxSandbox>,
	version: string,
): { installDir: string; launcher: string } {
	const releaseName = `camunda-modeler-${version}-linux-x64`;
	const installDir = join(sandbox.usrBin, releaseName);
	const launcher = join(sandbox.usrBin, "camunda-modeler");
	mkdirSync(join(installDir, "support"), { recursive: true });
	for (const file of [
		"camunda-modeler",
		"chrome-sandbox",
		"support/xdg_register.sh",
		"support/xdg_unregister.sh",
	]) {
		writeFileSync(join(installDir, file), "#!/bin/sh\n", { mode: 0o755 });
	}
	symlinkSync(join(releaseName, "camunda-modeler"), launcher);
	return { installDir, launcher };
}

/**
 * Wait for a running CLI to reach a handshake point (a file it writes). How
 * long the CLI takes to get there is not bounded: under full-suite load a cold
 * start with type stripping can take tens of seconds, so a short fixed
 * deadline fails a healthy run (https://github.com/camunda/c8ctl/issues/1575).
 * The deadline is the CLI's own safety-net timeout, and the wait ends early,
 * with the CLI's output, when the CLI exits without reaching the handshake.
 */
async function waitForCliHandshake<T>(
	run: Promise<SpawnResult>,
	fetchValue: () => T | undefined,
	label: string,
): Promise<T> {
	let exited: SpawnResult | undefined;
	void run.then((result) => {
		exited = result;
	});
	const outcome = await pollUntilValue<{ found: T } | { exited: SpawnResult }>(
		async () => {
			const found = fetchValue();
			if (found !== undefined) return { found };
			if (exited !== undefined) return { exited };
			return undefined;
		},
		DEFAULT_CLI_TIMEOUT,
		25,
		label,
	);
	if ("found" in outcome) return outcome.found;
	const result = outcome.exited;
	throw new Error(
		`the CLI exited (status ${result.status}, signal ${result.signal}) before ${label}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
	);
}

describe("Modeler installer path validation", () => {
	test("accepts strict release versions, names, and archive names only", () => {
		assert.strictEqual(assertModelerVersion("5.52.0"), "5.52.0");
		assert.strictEqual(
			modelerLinuxReleaseName("5.52.0"),
			"camunda-modeler-5.52.0-linux-x64",
		);
		assert.strictEqual(
			modelerLinuxArchiveName("5.52.0"),
			"camunda-modeler-5.52.0-linux-x64.tar.gz",
		);
		assert.strictEqual(
			assertModelerArchiveName("camunda-modeler-5.52.0-mac-arm64.zip"),
			"camunda-modeler-5.52.0-mac-arm64.zip",
		);
		for (const version of [
			"../5.52.0",
			"5.52.0/../../etc",
			"-5.52.0",
			"5.52.0-rc.1",
			"5.52.0\n",
			"5.52",
			"",
		]) {
			assert.throws(
				() => assertModelerVersion(version),
				/Invalid Camunda Modeler version/,
			);
			assert.throws(() => modelerLinuxReleaseName(version));
		}
		for (const name of [
			"camunda-modeler-5.52.0-linux-x64/..",
			"../camunda-modeler-5.52.0-linux-x64",
			"-camunda-modeler-5.52.0-linux-x64",
			"camunda-modeler-latest-linux-x64",
		]) {
			assert.throws(
				() => assertModelerLinuxReleaseName(name),
				/Invalid Camunda Modeler release name/,
			);
		}
		assert.throws(
			() => assertModelerArchiveName("camunda-modeler-5.52.0-linux-x64.sh"),
			/Invalid Camunda Modeler archive name/,
		);
	});

	test("keeps root-run paths inside the install root", () => {
		const root = realpathSync(
			mkdtempSync(join(tmpdir(), "c8ctl-modeler-paths-")),
		);
		const outside = realpathSync(
			mkdtempSync(join(tmpdir(), "c8ctl-modeler-outside-")),
		);
		try {
			const release = join(root, "camunda-modeler-5.52.0-linux-x64");
			mkdirSync(release);
			writeFileSync(join(release, "chrome-sandbox"), "");
			writeFileSync(join(outside, "chrome-sandbox"), "");

			assert.strictEqual(safePathInside(release, root), release);
			assert.strictEqual(
				safePathInside(join(root, "not-yet-there", "file"), root),
				join(root, "not-yet-there", "file"),
			);
			assert.strictEqual(
				safeRegularFileInside(join(release, "chrome-sandbox"), release),
				join(release, "chrome-sandbox"),
			);

			// Traversal, relative paths, the root itself, and control characters
			assert.throws(() => safePathInside(`${root}/../etc`, root), /"\.\."/);
			assert.throws(() => safePathInside("relative/path", root), /absolute/);
			assert.throws(() => safePathInside(root, root), /outside/);
			assert.throws(() => safePathInside(outside, root), /outside/);
			assert.throws(() => safePathInside(`${release}\n`, root), /unsafe/);
			assert.throws(() => safePathInside(`${release}\0`, root), /unsafe/);
			// A leading "-" would be read as an option
			assert.throws(() => safePathInside("-rf", root), /absolute/);
			assert.throws(
				() => safePathInside(join(root, "-rf"), root),
				/starts with "-"/,
			);

			// A symlinked parent directory that escapes the root
			symlinkSync(outside, join(root, "escape"));
			assert.throws(
				() => safePathInside(join(root, "escape", "chrome-sandbox"), root),
				/outside/,
			);
			// A symlink in place of chrome-sandbox is not a regular file
			const linked = join(root, "camunda-modeler-5.53.0-linux-x64");
			mkdirSync(linked);
			symlinkSync(
				join(outside, "chrome-sandbox"),
				join(linked, "chrome-sandbox"),
			);
			assert.throws(
				() => safeRegularFileInside(join(linked, "chrome-sandbox"), linked),
				/not a regular file/,
			);
			assert.throws(
				() => safeRegularFileInside(join(linked, "missing"), linked),
				/does not exist/,
			);
			assert.throws(() => safeRegularFileInside(release, root), /regular file/);

			// A release directory that is itself a symlink out of the root:
			// its regular files (chrome-sandbox, xdg scripts) are refused
			const linkedRelease = join(root, "camunda-modeler-5.54.0-linux-x64");
			symlinkSync(outside, linkedRelease);
			writeFileSync(join(outside, "xdg-mime.sh"), "");
			for (const name of ["chrome-sandbox", "xdg-mime.sh"]) {
				assert.throws(
					() =>
						safeReleaseFileInside({
							path: join(linkedRelease, name),
							dir: linkedRelease,
							root,
						}),
					/outside/,
				);
			}
			assert.strictEqual(
				safeReleaseFileInside({
					path: join(release, "chrome-sandbox"),
					dir: release,
					root,
				}),
				join(release, "chrome-sandbox"),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});
});

describe("Modeler installer helpers", () => {
	test("selects the latest stable release and architecture-specific archive", () => {
		const index = [
			'<a href="5.9.0/">5.9.0/</a>',
			'<a href="5.52.0/">5.52.0/</a>',
			'<a href="5.53.0-rc.1/">5.53.0-rc.1/</a>',
			'<a href="nightly/">nightly/</a>',
		].join("\n");

		assert.strictEqual(latestStableModelerVersion(index), "5.52.0");
		assert.strictEqual(
			modelerMacArchiveName("5.52.0", "arm64"),
			"camunda-modeler-5.52.0-mac-arm64.zip",
		);
		assert.strictEqual(
			modelerMacArchiveName("5.52.0", "x64"),
			"camunda-modeler-5.52.0-mac-x64.zip",
		);
		assert.throws(
			() => modelerMacArchiveName("5.52.0", "ia32"),
			/Unsupported macOS architecture/,
		);
	});

	test("compares stable Modeler versions without proposing a downgrade", () => {
		assert.ok(isNewerModelerVersion("5.53.0", "5.52.0"));
		assert.ok(!isNewerModelerVersion("5.52.0", "5.52.0"));
		assert.ok(!isNewerModelerVersion("5.51.0", "5.52.0"));
		assert.throws(
			() => isNewerModelerVersion("nightly", "5.52.0"),
			/Invalid Camunda Modeler version/,
		);
	});

	test("bases the download rate on bytes transferred this invocation", () => {
		// 64 MB resumed prefix plus 8 MB new bytes in 4 s: the rate is 2.0
		// MB/s, and the ETA covers the remaining 76 MB at that rate.
		const frame = renderDownloadProgress({
			received: 72 * MB,
			transferred: 8 * MB,
			total: 148 * MB,
			elapsedMs: 4_000,
			columns: 80,
			color: false,
		});
		assert.ok(frame.endsWith(" 48%  72.0/148.0 MB  2.0 MB/s  eta 0:38"), frame);
	});

	test("renders download progress that never wraps the terminal line", () => {
		for (const columns of [40, 60, 80, 120]) {
			const frame = renderDownloadProgress({
				received: 64 * MB,
				total: 148 * MB,
				elapsedMs: 4_000,
				columns,
				color: false,
			});
			assert.ok(frame.length < columns, `${columns} columns: "${frame}"`);
			if (columns >= 60) {
				assert.ok(
					frame.endsWith(" 43%  64.0/148.0 MB  16.0 MB/s  eta 0:06"),
					frame,
				);
			}
		}
		assert.strictEqual(
			renderDownloadProgress({
				received: 148 * MB,
				total: 148 * MB,
				elapsedMs: 2_000,
				columns: 80,
				color: false,
			}),
			`${"█".repeat(34)} 100%  148.0/148.0 MB  74.0 MB/s`,
		);
		// Too early for a meaningful rate: no speed or ETA, same bar width.
		assert.match(
			renderDownloadProgress({
				received: MB,
				total: 148 * MB,
				elapsedMs: 50,
				columns: 80,
				color: false,
			}),
			/^░{34} {3}0% {2}1\.0\/148\.0 MB$/,
		);
		assert.match(
			renderDownloadProgress({
				received: 2 * MB,
				total: 0,
				elapsedMs: 1_000,
				columns: 80,
				color: false,
			}),
			/^\S 2\.0 MB {2}2\.0 MB\/s$/,
		);
	});
});

describe("CLI behavioural: modeler install", () => {
	test("shows install help without a force option", async () => {
		const result = await c8WithOptions(
			{ env: { C8CTL_OUTPUT_MODE: "text" } },
			"modeler",
			"install",
			"--help",
		);

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(result.stdout.includes("c8ctl modeler install"));
		assert.ok(result.stdout.includes("Camunda Desktop Modeler"));
		assert.ok(!result.stdout.includes("--force"));
	});

	test("shows help for the update and uninstall lifecycle commands", async () => {
		for (const action of ["update", "uninstall"]) {
			const result = await c8WithOptions(
				{ env: { C8CTL_OUTPUT_MODE: "text" } },
				"modeler",
				action,
				"--help",
			);

			assert.strictEqual(result.status, 0, `${action}: ${result.stderr}`);
			assert.ok(result.stdout.includes(`c8ctl modeler ${action}`));
		}
	});

	test("modeler uninstall and remove reject unknown and swallowed flags before removal", {
		skip: !isMac,
	}, async () => {
		for (const action of ["uninstall", "remove"]) {
			for (const flags of [
				["--mistyped"],
				["--fields", "--mistyped"],
				["--fields=--mistyped"],
			]) {
				const sandbox = createSandbox();
				fakeReleaseTools(sandbox);
				const appPath = join(sandbox.applicationsRoot, MODELER_BUNDLE);
				writeMacApp(appPath, "5.52.0");

				try {
					const result = await sandbox.runAction(action, {}, ...flags);
					const output = result.stdout + result.stderr;
					assert.strictEqual(result.status, 1, output);
					assert.match(output, /--mistyped/);
					if (flags.length > 1) {
						assert.match(output, /looks like a flag/);
					}
					assert.ok(existsSync(appPath));
					assert.deepStrictEqual(sandbox.toolCalls(), []);
				} finally {
					sandbox.cleanup();
				}
			}
		}
	});

	test("modeler remove remains a compatibility alias for uninstall", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		const appPath = join(sandbox.applicationsRoot, MODELER_BUNDLE);
		writeMacApp(appPath, "5.52.0");

		try {
			const dryRun = await sandbox.runAction(
				"remove",
				{},
				"--dry-run",
				"--json",
			);
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			// The payload reports the canonical command regardless of the alias.
			assert.strictEqual(parseJson(dryRun).command, "modeler uninstall");

			const removed = await sandbox.runAction("remove");
			assert.strictEqual(removed.status, 0, removed.stderr);
			assert.match(removed.stdout, /Removed Camunda Modeler/);
			assert.ok(!existsSync(appPath));
		} finally {
			sandbox.cleanup();
		}
	});

	test("prints manual download instructions on unsupported platforms", async () => {
		const result = await c8WithOptions(
			{
				nodeArgs: [
					"--import",
					'data:text/javascript,import "node:os"; Object.defineProperty(process, "platform", { value: "freebsd" });',
				],
			},
			"modeler",
			"install",
		);

		assert.strictEqual(result.status, 1);
		assert.ok(
			(result.stdout + result.stderr).includes(
				"currently supports macOS, Windows, and Linux only",
			),
		);
		assert.ok(
			(result.stdout + result.stderr).includes(
				"Download Modeler manually from",
			),
		);
	});

	test("updates Homebrew installations only when an upgrade is available", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		sandbox.fakeTool(
			"brew",
			[
				'case "$*" in',
				'  "--version") exit 0 ;;',
				'  "list --cask --versions camunda-modeler") exit 0 ;;',
				'  "outdated --cask --quiet camunda-modeler")',
				// Like real brew, a named outdated cask makes `brew outdated` exit 1.
				'    if [ "$BREW_OUTDATED" = "1" ]; then printf "camunda-modeler\\n"; exit 1; fi ;;',
				'  "upgrade --cask camunda-modeler") exit 0 ;;',
				"  *) exit 1 ;;",
				"esac",
			].join("\n"),
		);
		const checks = [
			"brew --version",
			"brew list --cask --versions camunda-modeler",
			"brew outdated --cask --quiet camunda-modeler",
		];

		try {
			const dryRun = await sandbox.update(
				{ BREW_OUTDATED: "1" },
				"--dry-run",
				"--json",
			);
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			const preview = parseJson(dryRun);
			assert.strictEqual(preview.command, "modeler update");
			assert.match(String(preview.message), /brew upgrade --cask/);
			assert.deepStrictEqual(sandbox.toolCalls(), checks);

			sandbox.resetToolCalls();
			const current = await sandbox.update({ BREW_OUTDATED: "0" });
			assert.strictEqual(current.status, 0, current.stderr);
			assert.match(current.stdout, /already up to date/);
			assert.deepStrictEqual(sandbox.toolCalls(), checks);

			sandbox.resetToolCalls();
			const updated = await sandbox.update({ BREW_OUTDATED: "1" });
			assert.strictEqual(updated.status, 0, updated.stderr);
			assert.match(updated.stdout, /Updated Camunda Modeler with Homebrew/);
			assert.deepStrictEqual(sandbox.toolCalls(), [
				...checks,
				"brew upgrade --cask camunda-modeler",
			]);
		} finally {
			sandbox.cleanup();
		}
	});

	test("updates a signed direct macOS installation and leaves newer releases untouched", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		const appPath = join(sandbox.applicationsRoot, MODELER_BUNDLE);
		writeMacApp(appPath, "5.51.0");
		const release = {
			MODELER_RELEASE_VERSION: "5.52.0",
			MODEL_VERSION: "5.52.0",
		};

		try {
			const dryRun = await sandbox.update(release, "--dry-run", "--json");
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			const preview = parseJson(dryRun);
			assert.strictEqual(preview.dryRun, true);
			assert.strictEqual(preview.command, "modeler update");
			assert.match(String(preview.message), /5\.51\.0.*5\.52\.0/);
			assert.ok(!sandbox.toolCalls().some((call) => call.startsWith("ditto ")));

			sandbox.resetToolCalls();
			const updated = await sandbox.update(release);
			assert.strictEqual(updated.status, 0, updated.stderr);
			assert.match(updated.stdout, /Updated Camunda Modeler to 5\.52\.0/);
			assert.match(
				readFileSync(join(appPath, "Contents", "Info.plist"), "utf8"),
				/<string>5\.52\.0<\/string>/,
			);
			assert.ok(sandbox.toolCalls().some((call) => call.startsWith("ditto ")));
			assert.ok(
				sandbox
					.toolCalls()
					.some(
						(call) =>
							call === "lsregister -f /Applications/Camunda Modeler.app",
					),
			);

			sandbox.resetToolCalls();
			const current = await sandbox.update({
				MODELER_RELEASE_VERSION: "5.51.0",
			});
			assert.strictEqual(current.status, 0, current.stderr);
			assert.match(current.stdout, /already up to date/);
			assert.ok(!sandbox.toolCalls().some((call) => call.startsWith("ditto ")));
			assert.ok(
				!existsSync(sandbox.lockPath),
				"the lifecycle lock is released after updating",
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("rejects concurrent macOS lifecycle operations while the lock is held", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		const appPath = join(sandbox.applicationsRoot, MODELER_BUNDLE);
		writeMacApp(appPath, "5.51.0");
		writeFileSync(
			sandbox.lockPath,
			JSON.stringify({ pid: process.pid, token: "test" }),
		);

		try {
			for (const result of [
				await sandbox.install(),
				await sandbox.update(),
				await sandbox.uninstall(),
			]) {
				const output = result.stdout + result.stderr;
				assert.strictEqual(result.status, 1, output);
				assert.match(output, /Another c8ctl Modeler operation is in progress/);
			}
			assert.ok(
				existsSync(appPath),
				"the concurrent operations left the app untouched",
			);
			assert.ok(
				existsSync(sandbox.lockPath),
				"the lock owner remains untouched",
			);
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	test("keeps the staged previous macOS bundle when replacing the app fails", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		const appPath = join(sandbox.applicationsRoot, MODELER_BUNDLE);
		writeMacApp(appPath, "5.51.0");

		try {
			const failed = await sandbox.update({
				MODELER_RELEASE_VERSION: "5.52.0",
				MODEL_VERSION: "5.52.0",
				FAIL_APP_RENAME: "1",
			});
			assert.strictEqual(failed.status, 1);
			assert.match(failed.stdout + failed.stderr, /previous bundle remains at/);
			// The staging directory survives cleanup so the previous bundle
			// stays recoverable.
			const stagingDirs = readdirSync(sandbox.applicationsRoot).filter(
				(entry) => entry.startsWith(".c8ctl-modeler-update-"),
			);
			assert.strictEqual(stagingDirs.length, 1);
			const backup = join(
				sandbox.applicationsRoot,
				stagingDirs[0],
				"previous.app",
			);
			assert.match(
				readFileSync(join(backup, "Contents", "Info.plist"), "utf8"),
				/<string>5\.51\.0<\/string>/,
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("dry-runs and removes a signed direct macOS installation", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		const appPath = join(sandbox.applicationsRoot, MODELER_BUNDLE);
		writeMacApp(appPath, "5.52.0");

		try {
			const dryRun = await sandbox.uninstall({}, "--dry-run", "--json");
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			const preview = parseJson(dryRun);
			assert.strictEqual(preview.command, "modeler uninstall");
			assert.deepStrictEqual(preview.removalTarget, {
				method: "macos-app-bundle",
				path: "/Applications/Camunda Modeler.app",
			});
			assert.match(String(preview.message), /would remove/);
			assert.ok(existsSync(appPath));

			sandbox.resetToolCalls();
			const removed = await sandbox.uninstall();
			assert.strictEqual(removed.status, 0, removed.stderr);
			assert.match(removed.stdout, /Removed Camunda Modeler/);
			assert.ok(!existsSync(appPath));
			assert.ok(
				sandbox
					.toolCalls()
					.some(
						(call) =>
							call === "lsregister -u -f /Applications/Camunda Modeler.app",
					),
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("refuses to update or remove a direct macOS app not signed by Camunda", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		const appPath = join(sandbox.applicationsRoot, MODELER_BUNDLE);
		writeMacApp(appPath, "5.52.0");

		try {
			for (const result of [
				await sandbox.update({ FAIL_AT: "verify" }),
				await sandbox.uninstall({ FAIL_AT: "verify" }),
			]) {
				assert.strictEqual(result.status, 1);
				assert.match(result.stdout + result.stderr, /not signed by Camunda/);
				assert.ok(existsSync(appPath));
			}
		} finally {
			sandbox.cleanup();
		}
	});

	test("removes Homebrew installations with brew uninstall", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		const appPath = join(sandbox.applicationsRoot, MODELER_BUNDLE);
		mkdirSync(appPath);
		const homebrewEnv = { BREW_APP_PATH: appPath };
		sandbox.fakeTool(
			"brew",
			[
				'case "$*" in',
				'  "--version") exit 0 ;;',
				'  "list --cask --versions camunda-modeler") exit 0 ;;',
				'  "list --cask camunda-modeler") printf "%s\\n" "$BREW_APP_PATH"; exit 0 ;;',
				'  "uninstall --cask camunda-modeler") exit 0 ;;',
				"  *) exit 1 ;;",
				"esac",
			].join("\n"),
		);

		try {
			const dryRun = await sandbox.uninstall(
				homebrewEnv,
				"--dry-run",
				"--json",
			);
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			const preview = parseJson(dryRun);
			assert.deepStrictEqual(preview.removalTarget, {
				method: "homebrew-cask",
				path: realpathSync(appPath),
			});
			assert.match(String(preview.message), /brew uninstall --cask/);
			assert.ok(
				!sandbox
					.toolCalls()
					.some((call) => call === "brew uninstall --cask camunda-modeler"),
			);

			sandbox.resetToolCalls();
			const removed = await sandbox.uninstall(homebrewEnv);
			assert.strictEqual(removed.status, 0, removed.stderr);
			assert.match(removed.stdout, /Removed Camunda Modeler with Homebrew/);
			assert.deepStrictEqual(sandbox.toolCalls(), [
				"brew --version",
				"brew list --cask --versions camunda-modeler",
				"brew list --cask camunda-modeler",
				"brew uninstall --cask camunda-modeler",
				`lsregister -u -f ${realpathSync(appPath)}`,
			]);
		} finally {
			sandbox.cleanup();
		}
	});

	test("refuses to fall back to a direct app after a Homebrew removal preview", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		const appPath = join(sandbox.applicationsRoot, MODELER_BUNDLE);
		writeMacApp(appPath, "5.52.0");
		sandbox.fakeTool(
			"brew",
			[
				'case "$*" in',
				'  "--version") exit 0 ;;',
				'  "list --cask --versions camunda-modeler") exit 1 ;;',
				"  *) exit 1 ;;",
				"esac",
			].join("\n"),
		);

		try {
			const removed = await sandbox.uninstall({
				C8CTL_SETUP_MODELER_REMOVAL_TARGET: JSON.stringify({
					method: "homebrew-cask",
					path: "/opt/homebrew/Caskroom/camunda-modeler/5.52.0/Camunda Modeler.app",
				}),
			});
			const output = `${removed.stdout}\n${removed.stderr}`;
			assert.strictEqual(removed.status, 1, output);
			assert.match(output, /installation changed after the setup preview/);
			assert.ok(existsSync(appPath));
			assert.ok(
				!sandbox
					.toolCalls()
					.some((call) => call === "brew uninstall --cask camunda-modeler"),
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("refuses to remove a direct app at a different path than the preview", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		const appPath = join(sandbox.home, "Applications", MODELER_BUNDLE);
		writeMacApp(appPath, "5.52.0");

		try {
			const removed = await sandbox.uninstall({
				C8CTL_SETUP_MODELER_REMOVAL_TARGET: JSON.stringify({
					method: "macos-app-bundle",
					path: "/Applications/Camunda Modeler.app",
				}),
			});
			const output = `${removed.stdout}\n${removed.stderr}`;
			assert.strictEqual(removed.status, 1, output);
			assert.match(output, /installation changed after the setup preview/);
			assert.ok(existsSync(appPath));
		} finally {
			sandbox.cleanup();
		}
	});

	test("skips an existing installation", { skip: !isMac }, async () => {
		const sandbox = createSandbox();
		try {
			mkdirSync(join(sandbox.home, "Applications", MODELER_BUNDLE), {
				recursive: true,
			});

			const result = await sandbox.install();

			assert.strictEqual(result.status, 0, result.stderr);
			assert.match(result.stdout, /already installed at .*; skipping/);
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	test("warns when a skipped installation is older than the latest release", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		try {
			const appPath = join(sandbox.home, "Applications", MODELER_BUNDLE);
			writeMacApp(appPath, "5.52.0");

			const current = await sandbox.install();
			assert.strictEqual(current.status, 0, current.stderr);
			assert.strictEqual(current.stderr, "");

			writeMacApp(appPath, "5.51.0");
			const outdated = await sandbox.install({}, "--quiet");
			assert.strictEqual(outdated.status, 0, outdated.stderr);
			assert.match(
				outdated.stderr,
				/Camunda Modeler 5\.51\.0 is installed, but 5\.52\.0 is available\. Run `c8ctl modeler update` to update it\./,
			);
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	test("asks Homebrew about updates for a cask app in /Applications", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		try {
			// Homebrew moves cask apps into /Applications, so the bundle
			// path alone does not reveal that Homebrew owns it.
			writeMacApp(join(sandbox.applicationsRoot, MODELER_BUNDLE), "5.51.0");
			sandbox.fakeTool(
				"brew",
				[
					'case "$*" in',
					"  --version) exit 0 ;;",
					'  "list --cask --versions camunda-modeler") exit 0 ;;',
					'  "outdated --cask --quiet camunda-modeler")',
					'    if [ "$BREW_OUTDATED" = "1" ]; then printf "camunda-modeler\\n"; exit 1; fi ;;',
					"  *) exit 1 ;;",
					"esac",
				].join("\n"),
			);
			const checks = [
				"brew --version",
				"brew list --cask --versions camunda-modeler",
				"brew outdated --cask --quiet camunda-modeler",
			];

			const current = await sandbox.install({ BREW_OUTDATED: "0" });
			assert.strictEqual(current.status, 0, current.stderr);
			assert.match(current.stdout, /already installed at .*; skipping/);
			assert.strictEqual(current.stderr, "");
			assert.deepStrictEqual(sandbox.toolCalls(), checks);

			sandbox.resetToolCalls();
			const outdated = await sandbox.install({ BREW_OUTDATED: "1" });
			assert.strictEqual(outdated.status, 0, outdated.stderr);
			assert.match(
				outdated.stderr,
				/A newer Camunda Modeler is available with Homebrew\. Run `c8ctl modeler update` to update it\./,
			);
			assert.deepStrictEqual(sandbox.toolCalls(), checks);
		} finally {
			sandbox.cleanup();
		}
	});

	for (const homebrew of [true, false]) {
		test(`emits a JSON dry-run preview for ${homebrew ? "Homebrew" : "direct download"}`, {
			skip: !isMac,
		}, async () => {
			const sandbox = createSandbox();
			try {
				if (homebrew) {
					sandbox.fakeTool(
						"brew",
						'if [ "$1" = --version ]; then exit 0; fi\nexit 1',
					);
				}

				const result = await sandbox.install(
					{},
					"--dry-run",
					"--json",
					"--profile=not-configured",
				);

				assert.strictEqual(result.status, 0, result.stderr);
				const preview = parseJson(result);
				assert.strictEqual(preview.dryRun, true);
				assert.strictEqual(preview.command, "modeler install");
				assert.ok(typeof preview.message === "string");
				assert.match(
					preview.message,
					homebrew ? /brew install --cask/ : /would download .*Camunda Modeler/,
				);
				assert.strictEqual(result.stderr, "");
				assert.deepStrictEqual(
					sandbox.toolCalls(),
					homebrew
						? ["brew --version", "brew list --cask --versions camunda-modeler"]
						: [],
				);
				assert.deepStrictEqual(readdirSync(sandbox.applicationsRoot), []);
			} finally {
				sandbox.cleanup();
			}
		});
	}

	test("installs with Homebrew when available and registers the app", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		sandbox.fakeTool(
			"brew",
			[
				'case "$1" in',
				"  --version) exit 0 ;;",
				'  list) exit "$BREW_INSTALLED" ;;',
				// Like real brew, a named outdated cask makes `brew outdated` exit 1.
				'  outdated) printf "%s" "$BREW_OUTDATED"; [ -z "$BREW_OUTDATED" ] ;;',
				'  install) /bin/mkdir -p "$APPLICATIONS_ROOT/Camunda Modeler.app" ;;',
				"  *) exit 1 ;;",
				"esac",
			].join("\n"),
		);
		const brewChecks = [
			"brew --version",
			"brew list --cask --versions camunda-modeler",
		];
		try {
			const dryRun = await sandbox.install(
				{ BREW_INSTALLED: "1" },
				"--dry-run",
			);
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			assert.match(dryRun.stdout, /would install .*brew install --cask/);
			assert.deepStrictEqual(sandbox.toolCalls(), brewChecks);

			sandbox.resetToolCalls();
			const installed = await sandbox.install({
				BREW_INSTALLED: "1",
				C8CTL_SETUP_PROGRESS: "1",
			});
			assert.strictEqual(installed.status, 0, installed.stderr);
			assert.match(installed.stdout, /Installed Camunda Modeler with Homebrew/);
			assert.deepStrictEqual(
				setupProgressEvents(installed.stderr).map((event) => event.phase),
				["start", "end"],
			);
			assert.deepStrictEqual(sandbox.toolCalls(), [
				...brewChecks,
				"brew install --cask camunda-modeler",
				"lsregister -f /Applications/Camunda Modeler.app",
			]);

			// A cask installed outside the default app folders is found via Homebrew.
			rmSync(join(sandbox.applicationsRoot, MODELER_BUNDLE), {
				recursive: true,
			});
			sandbox.resetToolCalls();
			const alreadyInstalled = await sandbox.install({ BREW_INSTALLED: "0" });
			assert.strictEqual(alreadyInstalled.status, 0, alreadyInstalled.stderr);
			assert.match(alreadyInstalled.stdout, /already installed with Homebrew/);
			assert.strictEqual(alreadyInstalled.stderr, "");
			assert.deepStrictEqual(sandbox.toolCalls(), [
				...brewChecks,
				"brew outdated --cask --quiet camunda-modeler",
			]);

			const outdated = await sandbox.install({
				BREW_INSTALLED: "0",
				BREW_OUTDATED: "camunda-modeler",
			});
			assert.strictEqual(outdated.status, 0, outdated.stderr);
			assert.match(
				outdated.stderr,
				/A newer Camunda Modeler is available with Homebrew\. Run `c8ctl modeler update` to update it\./,
			);
		} finally {
			sandbox.cleanup();
		}
	});

	for (const mode of ["text", "json"]) {
		test(`quiet Homebrew installs hide chatter but keep failure details in ${mode} mode`, {
			skip: !isMac,
		}, async () => {
			const sandbox = createSandbox();
			try {
				sandbox.fakeTool(
					"brew",
					[
						'case "$1" in',
						"  --version) exit 0 ;;",
						"  list) exit 1 ;;",
						"  install)",
						'    if [ "$FAIL_AT" = brew ]; then printf "brew failure detail\\n" >&2; exit 2; fi',
						'    /bin/mkdir -p "$APPLICATIONS_ROOT/Camunda Modeler.app" ;;',
						"  *) exit 1 ;;",
						"esac",
					].join("\n"),
				);
				const env = { TOOL_CHATTER: "1", C8CTL_OUTPUT_MODE: mode };
				const failed = await sandbox.install(
					{ ...env, FAIL_AT: "brew" },
					"--quiet",
				);
				assert.strictEqual(failed.status, 1, failed.stderr);
				assert.doesNotMatch(failed.stdout, /brew routine stdout/);
				assert.match(failed.stderr, /brew failure detail/);

				const result = await sandbox.install(env, "--quiet");
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.stdout, "");
				assert.strictEqual(result.stderr, "");
				assert.ok(existsSync(join(sandbox.applicationsRoot, MODELER_BUNDLE)));
			} finally {
				sandbox.cleanup();
			}
		});
	}

	test("times out Homebrew probes and installs with an actionable hint", {
		skip: !isMac,
	}, async () => {
		const cases = [
			{
				body: "exec /bin/sleep 60",
				expected: /Could not check Homebrew timed out after .*brew --version/,
			},
			{
				body: 'if [ "$1" = "--version" ]; then exit 0; fi\nexec /bin/sleep 60',
				expected:
					/Could not check the Homebrew Modeler cask timed out after .*brew list --cask --versions camunda-modeler/,
			},
			{
				body: 'if [ "$1" = "--version" ]; then exit 0; fi\nif [ "$1" = "list" ]; then exit 1; fi\nexec /bin/sleep 60',
				expected:
					/Homebrew could not install Camunda Modeler timed out after .*brew install --cask camunda-modeler/,
			},
		];
		for (const scenario of cases) {
			const sandbox = createSandbox();
			sandbox.fakeTool("brew", scenario.body);
			try {
				const result = await sandbox.install({
					// Leave room for process startup under parallel test load; the fake
					// executable blocks indefinitely, so this still exercises timeout handling.
					C8CTL_MODELER_PACKAGE_MANAGER_TIMEOUT_MS: "2000",
				});
				assert.strictEqual(result.status, 1, result.stdout + result.stderr);
				assert.match(result.stdout + result.stderr, scenario.expected);
			} finally {
				sandbox.cleanup();
			}
		}
	});

	test("registers the Homebrew bundle in a custom application directory", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		const appDir = join(realpathSync(sandbox.home), "custom-apps");
		const appPath = join(appDir, MODELER_BUNDLE);
		const caskDir = join(sandbox.home, "Caskroom", "camunda-modeler", "5.52.0");
		try {
			mkdirSync(caskDir, { recursive: true });
			symlinkSync(appPath, join(caskDir, MODELER_BUNDLE));
			sandbox.fakeTool(
				"brew",
				[
					'case "$*" in',
					"  --version) exit 0 ;;",
					'  "list --cask --versions camunda-modeler") exit 1 ;;',
					`  "install --cask camunda-modeler") /bin/mkdir -p "${appPath}" ;;`,
					'  "list --cask camunda-modeler")',
					'    printf "%s\\n" "$HOME/Caskroom/camunda-modeler/5.52.0/INSTALL_RECEIPT.json" "$HOME/Caskroom/camunda-modeler/5.52.0/Camunda Modeler.app" ;;',
					"  *) exit 1 ;;",
					"esac",
				].join("\n"),
			);

			const result = await sandbox.install({
				HOMEBREW_CASK_OPTS: `--appdir=${appDir}`,
			});

			assert.strictEqual(result.status, 0, result.stderr);
			assert.match(result.stdout, /Installed Camunda Modeler with Homebrew/);
			assert.deepStrictEqual(readdirSync(sandbox.applicationsRoot), []);
			assert.deepStrictEqual(sandbox.toolCalls(), [
				"brew --version",
				"brew list --cask --versions camunda-modeler",
				"brew install --cask camunda-modeler",
				"brew list --cask camunda-modeler",
				`lsregister -f ${appPath}`,
			]);
		} finally {
			sandbox.cleanup();
		}
	});

	test("reports when Homebrew cannot locate the installed bundle", {
		skip: !isMac,
	}, async () => {
		for (const listing of [
			"exit 2",
			'printf "%s\\n" "$HOME/INSTALL_RECEIPT.json"',
		]) {
			const sandbox = createSandbox();
			try {
				sandbox.fakeTool(
					"brew",
					[
						'case "$*" in',
						'  --version|"install --cask camunda-modeler") exit 0 ;;',
						'  "list --cask --versions camunda-modeler") exit 1 ;;',
						`  "list --cask camunda-modeler") ${listing} ;;`,
						"  *) exit 1 ;;",
						"esac",
					].join("\n"),
				);

				const result = await sandbox.install();

				assert.strictEqual(result.status, 1, result.stdout);
				assert.match(
					result.stdout + result.stderr,
					/Could not locate the Camunda Modeler app installed by Homebrew/,
				);
				assert.doesNotMatch(result.stdout, /Installed Camunda Modeler/);
				assert.strictEqual(
					sandbox.toolCalls().at(-1),
					"brew list --cask camunda-modeler",
				);
			} finally {
				sandbox.cleanup();
			}
		}
	});

	test("installs the Camunda-signed release into /Applications without Homebrew", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		try {
			const dryRun = await sandbox.install({}, "--dry-run");
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			assert.match(
				dryRun.stdout,
				/would download .* to \/Applications\/Camunda Modeler\.app/,
			);
			assert.deepStrictEqual(sandbox.toolCalls(), []);

			const failures = {
				extract: /Could not extract Camunda Modeler/,
				verify: /not signed by Camunda/,
			};
			for (const [failAt, message] of Object.entries(failures)) {
				const failed = await sandbox.install({ FAIL_AT: failAt });
				assert.strictEqual(failed.status, 1, `${failAt}: ${failed.stdout}`);
				assert.match(failed.stdout + failed.stderr, message);
				// Nothing is published or left behind, so a retry starts clean.
				assert.deepStrictEqual(readdirSync(sandbox.applicationsRoot), []);
			}

			sandbox.resetToolCalls();
			const result = await sandbox.install();
			assert.strictEqual(result.status, 0, result.stderr);
			assert.match(
				result.stdout,
				/Installed Camunda Modeler 5\.52\.0 to \/Applications\/Camunda Modeler\.app/,
			);
			assert.deepStrictEqual(readdirSync(sandbox.applicationsRoot), [
				MODELER_BUNDLE,
			]);
			const [extract, verify, register] = sandbox.toolCalls();
			assert.match(
				extract,
				/^ditto -x -k \S+\/camunda-modeler-5\.52\.0-mac-(arm64|x64)\.zip /,
			);
			assert.match(
				verify,
				/^codesign --verify --deep --strict -R=.*leaf\[subject\.OU\] = "3JVGD57JQZ"/,
			);
			assert.strictEqual(
				register,
				"lsregister -f /Applications/Camunda Modeler.app",
			);

			const frames = result.stderr
				.split("\r\u001b[2K")
				.slice(1)
				.map((frame) => frame.trimEnd());
			assert.match(frames.at(-1) ?? "", / 100% /, result.stderr);
			for (const frame of frames) {
				assert.ok(frame.length < PROGRESS_COLUMNS, `wraps: "${frame}"`);
			}
		} finally {
			sandbox.cleanup();
		}
	});

	test("persists an interrupted release download and resumes it on a later invocation", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		const archiveName = modelerMacArchiveName("5.52.0", process.arch);
		const archivePath = join(
			sandbox.home,
			"data",
			"downloads",
			"modeler",
			archiveName,
		);
		const requestsFile = join(sandbox.home, "download-requests.jsonl");
		try {
			const failed = await sandbox.install({
				DOWNLOAD_DROP: "1",
				DOWNLOAD_REQUESTS_FILE: requestsFile,
				C8CTL_MODELER_DOWNLOAD_RETRY_DELAY_MS: "0",
			});
			assert.strictEqual(failed.status, 1, failed.stdout + failed.stderr);
			assert.match(
				failed.stdout + failed.stderr,
				/The incomplete download was kept at/,
			);
			assert.ok(existsSync(archivePath));
			assert.ok(statSync(archivePath).size > 0);
			assert.ok(existsSync(`${archivePath}.resume.json`));
			assert.doesNotMatch(
				readFileSync(`${archivePath}.resume.json`, "utf8"),
				/https?:\/\//,
			);

			const resumed = await sandbox.install({
				DOWNLOAD_REQUESTS_FILE: requestsFile,
				C8CTL_MODELER_DOWNLOAD_RETRY_DELAY_MS: "0",
			});
			assert.strictEqual(resumed.status, 0, resumed.stdout + resumed.stderr);
			assert.match(resumed.stdout, /Installed Camunda Modeler 5\.52\.0/);
			assert.strictEqual(existsSync(archivePath), false);
			assert.strictEqual(existsSync(`${archivePath}.resume.json`), false);

			const lastRequest = readFileSync(requestsFile, "utf8")
				.trim()
				.split("\n")
				.at(-1);
			assert.ok(lastRequest);
			const request: unknown = JSON.parse(lastRequest);
			assert.ok(typeof request === "object" && request !== null);
			assert.strictEqual(Reflect.get(request, "range"), "bytes=4-");
			assert.strictEqual(
				Reflect.get(request, "ifRange"),
				'"camunda-modeler-test-1"',
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("uses the configured mirror for Modeler release discovery", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		try {
			const result = await sandbox.install({
				C8CTL_MODELER_DOWNLOAD_URL: "https://mirror.example/modeler/",
				MODELER_MIRROR_ONLY: "1",
			});
			assert.strictEqual(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stdout, /Installed Camunda Modeler 5\.52\.0/);
			assert.ok(
				!existsSync(sandbox.lockPath),
				"the lifecycle lock is released after installing",
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("emits download speed for a quiet macOS Modeler download", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		try {
			const result = await sandbox.install(
				{
					C8CTL_SETUP_PROGRESS: "1",
					MODELER_PROGRESS_DELAY: "1",
				},
				"--quiet",
			);
			assert.strictEqual(result.status, 0, result.stderr);
			const events = setupProgressEvents(result.stderr);
			assert.strictEqual(events[0]?.phase, "start");
			assert.ok(
				events.some(
					(event) => event.type === "download" && event.phase === "progress",
				),
			);
			const progressEvent = events.find(
				(event) => event.type === "download" && event.phase === "progress",
			);
			assert.ok(
				progressEvent?.type === "download" &&
					progressEvent.phase === "progress",
			);
			assert.ok(
				typeof progressEvent.speedBytesPerSecond === "number" &&
					progressEvent.speedBytesPerSecond > 0,
			);
			const lastEvent = events.at(-1);
			assert.ok(lastEvent?.phase === "end" && lastEvent.success);
		} finally {
			sandbox.cleanup();
		}
	});

	test("emits speed and ETA for a quiet Linux Modeler download", {
		skip: isWindows,
	}, async () => {
		const sandbox = createLinuxSandbox();
		try {
			writeFileSync(
				join(sandbox.release, "progress-payload.bin"),
				progressPayload(),
			);
			execFileSync("tar", [
				"-czf",
				sandbox.archive,
				"-C",
				dirname(sandbox.release),
				basename(sandbox.release),
			]);
			const result = await sandbox.install(
				{
					C8CTL_SETUP_PROGRESS: "1",
					MODELER_PROGRESS_CHUNKS: "1",
				},
				"--quiet",
			);
			assert.strictEqual(result.status, 0, result.stderr);
			const progressEvent = setupProgressEvents(result.stderr).find(
				(event) => event.type === "download" && event.phase === "progress",
			);
			assert.ok(
				progressEvent?.type === "download" &&
					progressEvent.phase === "progress",
			);
			assert.ok(
				typeof progressEvent.speedBytesPerSecond === "number" &&
					progressEvent.speedBytesPerSecond > 0,
			);
			assert.ok(
				typeof progressEvent.etaSeconds === "number" &&
					progressEvent.etaSeconds > 0,
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("uses the Modeler data-directory hint when a resumed archive cannot be written", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		const archiveName = modelerMacArchiveName("5.52.0", process.arch);
		const archivePath = join(
			sandbox.home,
			"data",
			"downloads",
			"modeler",
			archiveName,
		);
		try {
			const interrupted = await sandbox.install({
				DOWNLOAD_DROP: "1",
				C8CTL_MODELER_DOWNLOAD_RETRY_DELAY_MS: "0",
			});
			assert.strictEqual(
				interrupted.status,
				1,
				interrupted.stdout + interrupted.stderr,
			);
			assert.ok(existsSync(archivePath));
			assert.ok(statSync(archivePath).size > 0);
			chmodSync(archivePath, 0o444);

			const failed = await sandbox.install({
				C8CTL_MODELER_DOWNLOAD_RETRY_DELAY_MS: "0",
			});
			const output = failed.stdout + failed.stderr;
			assert.strictEqual(failed.status, 1, output);
			assert.match(output, /Set C8CTL_DATA_DIR to a different directory/);
			assert.doesNotMatch(output, /C8RUN_CACHE_DIR/);
		} finally {
			sandbox.cleanup();
		}
	});

	test("includes proxy, CA, mirror, and manual-download hints on TLS failures", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		try {
			const result = await sandbox.install({
				DOWNLOAD_TLS_ERROR: "1",
				HTTPS_PROXY: "http://proxy-user:proxy-secret@proxy.example:8080",
				C8CTL_MODELER_DOWNLOAD_URL: "https://mirror.example/modeler",
			});
			const output = result.stdout + result.stderr;
			assert.strictEqual(result.status, 1, output);
			assert.match(output, /HTTPS_PROXY is set/);
			assert.match(output, /NODE_USE_ENV_PROXY=1/);
			assert.match(output, /NODE_EXTRA_CA_CERTS/);
			assert.match(output, /C8CTL_MODELER_DOWNLOAD_URL/);
			assert.match(output, /Download manually from https:\/\/mirror\.example/);
			assert.doesNotMatch(output, /proxy-user|proxy-secret/);
		} finally {
			sandbox.cleanup();
		}
	});

	test("rejects a Modeler mirror URL with credentials before any request", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		try {
			const result = await sandbox.install({
				C8CTL_MODELER_DOWNLOAD_URL:
					"https://user:mirror-secret@mirror.example/modeler/",
			});
			const output = result.stdout + result.stderr;
			assert.strictEqual(result.status, 1, output);
			assert.match(output, /contains credentials/);
			assert.match(output, /C8CTL_MODELER_DOWNLOAD_URL/);
			assert.doesNotMatch(output, /mirror-secret/);
		} finally {
			sandbox.cleanup();
		}
	});

	test("applies download failure diagnostics when release discovery fails", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		try {
			const result = await sandbox.install({
				INDEX_TLS_ERROR: "1",
				HTTPS_PROXY: "http://proxy-user:proxy-secret@proxy.example:8080",
				C8CTL_MODELER_DOWNLOAD_URL: "https://mirror.example/modeler",
				C8CTL_MODELER_DOWNLOAD_RETRY_DELAY_MS: "0",
			});
			const output = result.stdout + result.stderr;
			assert.strictEqual(result.status, 1, output);
			assert.match(output, /HTTPS_PROXY is set/);
			assert.match(output, /NODE_EXTRA_CA_CERTS/);
			assert.match(output, /C8CTL_MODELER_DOWNLOAD_URL/);
			assert.doesNotMatch(output, /proxy-user|proxy-secret/);
		} finally {
			sandbox.cleanup();
		}
	});

	test("retries release discovery on a transient failure and installs", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		try {
			const result = await sandbox.install({
				INDEX_FAILURES: "2",
				C8CTL_MODELER_DOWNLOAD_RETRY_DELAY_MS: "0",
			});
			assert.strictEqual(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stdout, /Installed Camunda Modeler 5\.52\.0/);
			assert.match(result.stderr, /Retrying \(1\/3\)/);
		} finally {
			sandbox.cleanup();
		}
	});

	test("installs on Linux with a relative C8CTL_DATA_DIR", {
		skip: isWindows,
	}, async () => {
		const sandbox = createLinuxSandbox();
		try {
			const result = await sandbox.installFrom(sandbox.home, {
				C8CTL_DATA_DIR: "./.c8ctl",
			});
			assert.strictEqual(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stdout, /Installed Camunda Modeler 5\.52\.0/);
		} finally {
			sandbox.cleanup();
		}
	});

	test("installs to ~/Applications when /Applications is not writable", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		try {
			const result = await sandbox.install({ APPLICATIONS_READONLY: "1" });

			const userApp = join(sandbox.home, "Applications", MODELER_BUNDLE);
			assert.strictEqual(result.status, 0, result.stderr);
			assert.match(result.stdout, /\/Applications is not writable/);
			assert.ok(existsSync(join(userApp, "Contents", "Info.plist")));
			assert.deepStrictEqual(readdirSync(sandbox.applicationsRoot), []);
			assert.strictEqual(
				sandbox.toolCalls().at(-1),
				`lsregister -f ${userApp}`,
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("skips an existing Windows installation", {
		skip: !isWindows,
	}, async () => {
		const sandbox = createWindowsSandbox();
		try {
			mkdirSync(sandbox.installDir, { recursive: true });
			writeFileSync(join(sandbox.installDir, MODELER_EXECUTABLE), "");

			const result = await sandbox.install();

			assert.strictEqual(result.status, 0, result.stderr);
			assert.match(result.stdout, /already installed at .*; skipping/);
			assert.strictEqual(result.stderr, "");
			assert.deepStrictEqual(sandbox.toolCalls(), [
				"winget list --upgrade-available --id Camunda.Modeler --exact --source winget",
			]);
		} finally {
			sandbox.cleanup();
		}
	});

	for (const quiet of [false, true]) {
		test(`warns when a skipped Windows installation is outdated${quiet ? " with --quiet" : ""}`, {
			skip: !isWindows,
		}, async () => {
			const sandbox = createWindowsSandbox();
			try {
				mkdirSync(sandbox.installDir, { recursive: true });
				writeFileSync(join(sandbox.installDir, MODELER_EXECUTABLE), "");

				const result = await sandbox.install(
					{ WINGET: "installed", WINGET_UPGRADE: "available" },
					...(quiet ? ["--quiet"] : []),
				);

				assert.strictEqual(result.status, 0, result.stderr);
				assert.match(
					result.stderr,
					/A newer Camunda Modeler is available with winget\. Run `c8ctl modeler update` to update it\./,
				);
			} finally {
				sandbox.cleanup();
			}
		});
	}

	test("skips an existing installation when the update check fails", {
		skip: !isWindows,
	}, async () => {
		const sandbox = createWindowsSandbox();
		try {
			mkdirSync(sandbox.installDir, { recursive: true });
			writeFileSync(join(sandbox.installDir, MODELER_EXECUTABLE), "");

			const result = await sandbox.install({ WINGET: "missing" });

			assert.strictEqual(result.status, 0, result.stderr);
			assert.match(result.stdout, /already installed at .*; skipping/);
			assert.strictEqual(result.stderr, "");
		} finally {
			sandbox.cleanup();
		}
	});

	test("emits a JSON dry-run preview for winget", {
		skip: !isWindows,
	}, async () => {
		const sandbox = createWindowsSandbox();
		try {
			const result = await sandbox.install(
				{ C8CTL_OUTPUT_MODE: "json" },
				"--dry-run",
			);
			assert.strictEqual(result.status, 0, result.stderr);
			const preview = parseJson(result);
			assert.strictEqual(preview.dryRun, true);
			assert.strictEqual(preview.command, "modeler install");
			assert.deepStrictEqual(sandbox.toolCalls(), [
				"winget --version",
				"winget list --id Camunda.Modeler --exact --source winget",
			]);
		} finally {
			sandbox.cleanup();
		}
	});

	for (const mode of ["text", "json"]) {
		test(`quiet winget installs hide chatter but keep failure details in ${mode} mode`, {
			skip: !isWindows,
		}, async () => {
			const sandbox = createWindowsSandbox();
			try {
				const env = { TOOL_CHATTER: "1", C8CTL_OUTPUT_MODE: mode };
				const failed = await sandbox.install(
					{ ...env, WINGET: "failing" },
					"--quiet",
				);
				assert.strictEqual(failed.status, 1, failed.stderr);
				assert.match(failed.stderr, /winget routine stdout/);
				assert.match(failed.stderr, /winget routine stderr/);

				const installed = await sandbox.install(env, "--quiet");
				assert.strictEqual(installed.status, 0, installed.stderr);
				assert.strictEqual(installed.stdout, "");
				assert.strictEqual(installed.stderr, "");
			} finally {
				sandbox.cleanup();
			}
		});
	}

	test("installs with winget, then registers file types and a Start Menu shortcut", {
		skip: !isWindows,
	}, async () => {
		const sandbox = createWindowsSandbox();
		const executable = join(sandbox.installDir, MODELER_EXECUTABLE);
		const wingetChecks = [
			"winget --version",
			"winget list --id Camunda.Modeler --exact --source winget",
		];
		try {
			const dryRun = await sandbox.install({}, "--dry-run");
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			assert.match(dryRun.stdout, /would install .* with `winget install/);
			assert.deepStrictEqual(sandbox.toolCalls(), wingetChecks);

			sandbox.resetToolCalls();
			const installed = await sandbox.install({
				C8CTL_SETUP_PROGRESS: "1",
			});
			assert.strictEqual(installed.status, 0, installed.stderr);
			assert.deepStrictEqual(
				setupProgressEvents(installed.stderr).map((event) => event.phase),
				["start", "end"],
			);
			assert.ok(
				installed.stdout.includes(
					`Installed Camunda Modeler with winget to ${sandbox.installDir}`,
				),
				installed.stdout,
			);
			const calls = sandbox.toolCalls();
			assert.deepStrictEqual(calls.slice(0, 3), [
				...wingetChecks,
				`winget install --id Camunda.Modeler --exact --source winget --scope user --location ${sandbox.installDir}`,
			]);
			for (const type of ["bpmn", "dmn", "form", "rpa"]) {
				const progId = `CamundaModeler.${type.toUpperCase()}`;
				for (const [key, value] of [
					[`.${type}`, progId],
					[`${progId}\\shell\\open\\command`, `"${executable}" "%1"`],
				]) {
					const call = `reg add HKCU\\Software\\Classes\\${key} /ve /d ${value} /f`;
					assert.ok(calls.includes(call), `missing: ${call}`);
				}
			}
			assert.strictEqual(readFileSync(sandbox.shortcut, "utf-8"), executable);

			// A package installed with winget elsewhere is found via winget.
			rmSync(sandbox.installDir, { recursive: true });
			sandbox.resetToolCalls();
			const alreadyInstalled = await sandbox.install({ WINGET: "installed" });
			assert.strictEqual(alreadyInstalled.status, 0, alreadyInstalled.stderr);
			assert.match(alreadyInstalled.stdout, /already installed with winget/);
			assert.deepStrictEqual(sandbox.toolCalls(), [
				...wingetChecks,
				"winget list --upgrade-available --id Camunda.Modeler --exact --source winget",
			]);
		} finally {
			sandbox.cleanup();
		}
	});

	test("updates winget installations only when an upgrade is available", {
		skip: !isWindows,
	}, async () => {
		const sandbox = createWindowsSandbox();
		const checks = [
			"winget --version",
			"winget list --id Camunda.Modeler --exact --source winget",
			"winget list --upgrade-available --id Camunda.Modeler --exact --source winget",
		];

		try {
			const dryRun = await sandbox.update(
				{ WINGET: "installed", WINGET_UPGRADE: "available" },
				"--dry-run",
				"--json",
			);
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			const preview = parseJson(dryRun);
			assert.strictEqual(preview.command, "modeler update");
			assert.match(String(preview.message), /winget upgrade/);
			assert.deepStrictEqual(sandbox.toolCalls(), checks);

			sandbox.resetToolCalls();
			const current = await sandbox.update({ WINGET: "installed" });
			assert.strictEqual(current.status, 0, current.stderr);
			assert.match(current.stdout, /already up to date/);
			assert.deepStrictEqual(sandbox.toolCalls(), checks);

			sandbox.resetToolCalls();
			const updated = await sandbox.update({
				WINGET: "installed",
				WINGET_UPGRADE: "available",
			});
			assert.strictEqual(updated.status, 0, updated.stderr);
			assert.match(updated.stdout, /Updated Camunda Modeler with winget/);
			assert.deepStrictEqual(sandbox.toolCalls(), [
				...checks,
				"winget upgrade --id Camunda.Modeler --exact --source winget",
			]);
		} finally {
			sandbox.cleanup();
		}
	});

	test("dry-runs and removes a winget installation and its registrations", {
		skip: !isWindows,
	}, async () => {
		const sandbox = createWindowsSandbox();
		const executable = join(sandbox.installDir, MODELER_EXECUTABLE);

		try {
			const installed = await sandbox.install();
			assert.strictEqual(installed.status, 0, installed.stderr);
			assert.ok(existsSync(executable));
			assert.ok(existsSync(sandbox.shortcut));

			sandbox.resetToolCalls();
			const dryRun = await sandbox.uninstall(
				{ WINGET: "installed" },
				"--dry-run",
				"--json",
			);
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			const preview = parseJson(dryRun);
			assert.strictEqual(preview.command, "modeler uninstall");
			assert.deepStrictEqual(preview.removalTarget, {
				method: "winget-package",
				path: sandbox.installDir,
			});
			assert.match(String(preview.message), /winget uninstall/);
			assert.ok(existsSync(executable));
			assert.ok(existsSync(sandbox.shortcut));

			sandbox.resetToolCalls();
			const removed = await sandbox.uninstall({ WINGET: "installed" });
			assert.strictEqual(removed.status, 0, removed.stderr);
			assert.match(removed.stdout, /Removed Camunda Modeler with winget/);
			assert.ok(!existsSync(executable));
			assert.ok(!existsSync(sandbox.shortcut));
			assert.ok(
				sandbox
					.toolCalls()
					.some((call) => call.startsWith("winget uninstall ")),
			);
			assert.ok(
				sandbox.toolCalls().some((call) => call.startsWith("powershell ")),
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("refuses to manage an unregistered Windows installation", {
		skip: !isWindows,
	}, async () => {
		const sandbox = createWindowsSandbox();
		try {
			mkdirSync(sandbox.installDir, { recursive: true });
			writeFileSync(join(sandbox.installDir, MODELER_EXECUTABLE), "");

			const results = [
				await sandbox.update({ WINGET: "unregistered" }),
				await sandbox.uninstall({ WINGET: "unregistered" }),
			];

			for (const result of results) {
				assert.strictEqual(result.status, 1);
				assert.match(
					result.stdout + result.stderr,
					/not installed with winget/,
				);
			}
			assert.ok(existsSync(join(sandbox.installDir, MODELER_EXECUTABLE)));
			assert.ok(
				!sandbox
					.toolCalls()
					.some(
						(call) =>
							call.startsWith("winget upgrade ") ||
							call.startsWith("winget uninstall "),
					),
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("quiet TTY downloads hide progress and tool chatter but keep failure details", {
		skip: !isMac,
	}, async () => {
		const sandbox = createSandbox();
		fakeReleaseTools(sandbox);
		try {
			const env = { TOOL_CHATTER: "1" };
			const failed = await sandbox.install(
				{ ...env, FAIL_AT: "verify" },
				"--quiet",
			);
			assert.strictEqual(failed.status, 1, failed.stderr);
			assert.match(failed.stderr, /not signed by Camunda/);
			assert.match(failed.stderr, /codesign routine stdout/);
			assert.match(failed.stderr, /codesign routine stderr/);

			const result = await sandbox.install(env, "--quiet");
			assert.strictEqual(result.status, 0, result.stderr);
			assert.strictEqual(result.stdout, "");
			assert.strictEqual(result.stderr, "");
			assert.ok(
				existsSync(
					join(
						sandbox.applicationsRoot,
						MODELER_BUNDLE,
						"Contents",
						"Info.plist",
					),
				),
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("prints manual download instructions when winget is missing or fails", {
		skip: !isWindows,
	}, async () => {
		const sandbox = createWindowsSandbox();
		const failures = {
			missing: /winget is not available/,
			failing:
				/winget could not install Camunda Modeler \(exit code 0x8A150010\)/,
		};
		try {
			for (const [winget, message] of Object.entries(failures)) {
				const result = await sandbox.install({ WINGET: winget });
				const output = result.stdout + result.stderr;
				assert.strictEqual(result.status, 1, `${winget}: ${output}`);
				assert.match(output, message);
				assert.match(output, /Download manually from /);
				assert.ok(!existsSync(sandbox.shortcut));
			}
		} finally {
			sandbox.cleanup();
		}
	});

	test("times out winget probes and installs with an actionable hint", async () => {
		const scenarios: { env: Record<string, string>; expected: RegExp }[] = [
			{
				env: { WINGET_TIMEOUT_COMMAND: "--version" },
				expected: /Could not check winget timed out after .*winget --version/,
			},
			{
				env: {
					WINGET: "available",
					WINGET_TIMEOUT_COMMAND: "install",
				},
				expected:
					/winget could not install Camunda Modeler timed out after .*winget install/,
			},
		];
		for (const scenario of scenarios) {
			const sandbox = createWindowsSandbox();
			try {
				const result = await sandbox.install({
					C8CTL_MODELER_PACKAGE_MANAGER_TIMEOUT_MS: "50",
					...scenario.env,
				});
				assert.strictEqual(result.status, 1, result.stdout + result.stderr);
				assert.match(result.stdout + result.stderr, scenario.expected);
			} finally {
				sandbox.cleanup();
			}
		}
	});

	test("skips only an executable Modeler on PATH on Linux", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const onPath = join(sandbox.binDir, "camunda-modeler");
		try {
			for (const create of [
				() => mkdirSync(onPath),
				() => writeFileSync(onPath, "", { mode: 0o644 }),
			]) {
				create();
				const dryRun = await sandbox.install({}, "--dry-run");
				assert.match(dryRun.stdout, /Dry run: would download/, dryRun.stderr);
				rmSync(onPath, { recursive: true });
			}
			sandbox.fakeTool("camunda-modeler");

			const result = await sandbox.install();

			assert.strictEqual(result.status, 0, result.stderr);
			assert.match(
				result.stdout,
				/already installed at \S+\/bin\/camunda-modeler; skipping/,
			);
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	for (const quiet of [false, true]) {
		test(`warns when a skipped managed Linux installation is outdated${quiet ? " with --quiet" : ""}`, {
			skip: !isLinux,
		}, async () => {
			const sandbox = createLinuxSandbox();
			addLinuxInstall(sandbox, "5.51.0");
			try {
				const result = await sandbox.install({}, ...(quiet ? ["--quiet"] : []));

				assert.strictEqual(result.status, 0, result.stderr);
				assert.match(
					result.stderr,
					/Camunda Modeler 5\.51\.0 is installed, but 5\.52\.0 is available\. Run `c8ctl modeler update` to update it\./,
				);
				assert.deepStrictEqual(sandbox.toolCalls(), []);
			} finally {
				sandbox.cleanup();
			}
		});
	}

	test("does not warn when a skipped managed Linux installation is current", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		addLinuxInstall(sandbox, "5.52.0");
		try {
			const result = await sandbox.install();

			assert.strictEqual(result.status, 0, result.stderr);
			assert.match(result.stdout, /already installed at .*; skipping/);
			assert.doesNotMatch(result.stderr, /is available/);
		} finally {
			sandbox.cleanup();
		}
	});

	test("skips a managed Linux installation when the update check fails", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		addLinuxInstall(sandbox, "5.51.0");
		try {
			const result = await sandbox.install({ FAIL_RELEASE_INDEX: "1" });

			assert.strictEqual(result.status, 0, result.stderr);
			assert.match(result.stdout, /already installed at .*; skipping/);
			assert.doesNotMatch(result.stderr, /is available/);
		} finally {
			sandbox.cleanup();
		}
	});

	test("finds Modeler in a sandboxed /bin PATH entry on Linux", {
		skip: isWindows,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const pathSuffix = basename(sandbox.home);
		const pathEntry = join("/bin", pathSuffix);
		const modeler = join(sandbox.binRoot, pathSuffix, "camunda-modeler");
		mkdirSync(dirname(modeler), { recursive: true });
		writeFileSync(modeler, "#!/bin/sh\n", { mode: 0o755 });
		try {
			const result = await sandbox.install(
				{
					PATH: [sandbox.binDir, "/usr/bin", pathEntry].join(delimiter),
				},
				"--dry-run",
			);

			assert.strictEqual(result.status, 0, result.stderr);
			assert.ok(
				result.stdout.includes(
					`already installed at ${pathEntry}/camunda-modeler; skipping`,
				),
				result.stdout,
			);
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	test("finds Modeler in empty PATH components on Linux", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const modeler = join(sandbox.home, "camunda-modeler");
		writeFileSync(modeler, "#!/bin/sh\n", { mode: 0o755 });
		const paths = [
			["", sandbox.binDir],
			[sandbox.binDir, ""],
			[sandbox.binDir, "", sandbox.binDir],
		];
		try {
			for (const entries of paths) {
				const result = await sandbox.installFrom(
					sandbox.home,
					{ PATH: entries.join(delimiter) },
					"--dry-run",
				);
				assert.strictEqual(result.status, 0, result.stderr);
				assert.match(
					result.stdout,
					/already installed at camunda-modeler; skipping/,
					result.stdout,
				);
				assert.deepStrictEqual(sandbox.toolCalls(), []);
			}
		} finally {
			sandbox.cleanup();
		}
	});

	test("does not search the current directory when PATH is unset on Linux", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		writeFileSync(join(sandbox.home, "camunda-modeler"), "#!/bin/sh\n", {
			mode: 0o755,
		});
		try {
			const result = await sandbox.installFrom(
				sandbox.home,
				{ UNSET_PATH: "1" },
				"--dry-run",
			);
			assert.strictEqual(result.status, 0, result.stderr);
			assert.match(result.stdout, /Dry run: would download/);
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	test("finds xdg-utils in an empty PATH component on Linux", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		writeFileSync(join(sandbox.home, "xdg-mime"), "#!/bin/sh\n", {
			mode: 0o755,
		});
		try {
			const result = await sandbox.installFrom(sandbox.home, {
				PATH: ["", sandbox.binDir, "/usr/bin", "/bin"].join(delimiter),
			});
			const output = result.stdout + result.stderr;
			assert.strictEqual(result.status, 0, output);
			assert.ok(!output.includes("xdg-utils is not installed"), output);
			assert.ok(
				sandbox
					.toolCalls()
					.includes(
						"/bin/bash -- /usr/bin/camunda-modeler-5.52.0-linux-x64/support/xdg_register.sh",
					),
				sandbox.toolCalls().join("\n"),
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("finds xdg-utils in a sandboxed /bin PATH entry on Linux", {
		skip: isWindows,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const pathSuffix = basename(sandbox.home);
		const pathEntry = join("/bin", pathSuffix);
		const xdgMime = join(sandbox.binRoot, pathSuffix, "xdg-mime");
		mkdirSync(dirname(xdgMime), { recursive: true });
		writeFileSync(xdgMime, "#!/bin/sh\n", { mode: 0o755 });
		try {
			const result = await sandbox.install({
				PATH: [sandbox.binDir, "/usr/bin", pathEntry].join(delimiter),
			});
			const output = result.stdout + result.stderr;

			assert.strictEqual(result.status, 0, output);
			assert.ok(!output.includes("xdg-utils is not installed"), output);
			assert.ok(
				sandbox
					.toolCalls()
					.includes(
						"/bin/bash -- /usr/bin/camunda-modeler-5.52.0-linux-x64/support/xdg_register.sh",
					),
				sandbox.toolCalls().join("\n"),
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("installs the release into /usr/bin with sudo as documented, then registers file types", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const releaseDir = "/usr/bin/camunda-modeler-5.52.0-linux-x64";
		sandbox.fakeTool("xdg-mime");
		try {
			const dryRun = await sandbox.install({}, "--dry-run");
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			assert.match(dryRun.stdout, /would download .* to \/usr\/bin as root/);
			assert.deepStrictEqual(sandbox.toolCalls(), []);

			const result = await sandbox.install();
			assert.strictEqual(result.status, 0, result.stderr);
			assert.ok(
				result.stdout.includes(
					`Installed Camunda Modeler 5.52.0 to ${releaseDir}.`,
				),
				result.stdout,
			);
			const [authenticate, removeLauncher, extract, ...rest] =
				sandbox.toolCalls();
			assert.strictEqual(authenticate, "sudo true");
			assert.strictEqual(
				removeLauncher,
				"sudo rm -f -- /usr/bin/camunda-modeler",
			);
			assert.match(
				extract,
				/^sudo tar --no-same-owner -xzf \S+\/camunda-modeler-5\.52\.0-linux-x64\.tar\.gz -C \/usr\/bin$/,
			);
			assert.deepStrictEqual(rest, [
				`sudo chmod -- 4755 ${releaseDir}/chrome-sandbox`,
				"sudo ln -sfn -- camunda-modeler-5.52.0-linux-x64/camunda-modeler /usr/bin/camunda-modeler",
				`/bin/bash -- ${releaseDir}/support/xdg_register.sh`,
			]);
			const installed = join(sandbox.usrBin, basename(releaseDir));
			assert.strictEqual(
				// The stubbed chmod drops the setuid bit (see LINUX_PRELOAD); the
				// requested 4755 is asserted in the tool calls above.
				statSync(join(installed, "chrome-sandbox")).mode & 0o7777,
				0o755,
			);
			assert.strictEqual(
				readlinkSync(join(sandbox.usrBin, "camunda-modeler")),
				"camunda-modeler-5.52.0-linux-x64/camunda-modeler",
			);

			sandbox.resetToolCalls();
			const again = await sandbox.install();
			assert.strictEqual(again.status, 0, again.stderr);
			assert.match(
				again.stdout,
				/already installed at \/usr\/bin\/camunda-modeler; skipping/,
			);
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	for (const mode of ["text", "json"]) {
		test(`quiet Linux installs hide tool chatter but keep registration failures in ${mode} mode`, {
			skip: !isLinux,
		}, async () => {
			for (const fails of [false, true]) {
				const sandbox = createLinuxSandbox();
				sandbox.fakeTool("xdg-mime");
				try {
					const result = await sandbox.install(
						{
							TOOL_CHATTER: "1",
							C8CTL_OUTPUT_MODE: mode,
							FAIL_AT: fails ? "register" : "",
						},
						"--quiet",
					);
					assert.strictEqual(result.status, 0, result.stderr);
					assert.strictEqual(result.stdout, "");
					if (fails) {
						assert.match(result.stderr, /Could not register Camunda Modeler/);
						assert.match(result.stderr, /registration routine stdout/);
						assert.match(result.stderr, /registration routine stderr/);
						assert.match(result.stderr, /xdg_register\.sh to retry/);
					} else {
						assert.strictEqual(result.stderr, "");
					}
				} finally {
					sandbox.cleanup();
				}
			}
		});
	}

	test("installs as root without sudo, and explains how to register file types without xdg-utils", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		try {
			const result = await sandbox.install({ FAKE_UID: "0" });

			const output = result.stdout + result.stderr;
			assert.strictEqual(result.status, 0, output);
			const calls = sandbox.toolCalls();
			assert.deepStrictEqual(
				calls.map((call) => call.split(" ")[0]),
				["true", "rm", "tar", "chmod", "ln"],
			);
			assert.ok(
				output.includes(
					"xdg-utils is not installed. Install xdg-utils, then run /usr/bin/camunda-modeler-5.52.0-linux-x64/support/xdg_register.sh.",
				),
				output,
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("prints manual download instructions for other architectures or without sudo", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const failures: Array<[Record<string, string>, RegExp, string[]]> = [
			[{ FAKE_ARCH: "arm64" }, /Unsupported Linux architecture "arm64"/, []],
			[
				{ FAIL_AT: "true" },
				/Could not get root privileges \(exit code 1\)/,
				["sudo true"],
			],
		];
		try {
			for (const [env, message, calls] of failures) {
				sandbox.resetToolCalls();
				const result = await sandbox.install(env);
				const output = result.stdout + result.stderr;
				assert.strictEqual(result.status, 1, output);
				assert.match(output, message);
				assert.match(output, /Download manually from /);
				assert.deepStrictEqual(sandbox.toolCalls(), calls);
				assert.deepStrictEqual(readdirSync(sandbox.usrBin), []);
			}
		} finally {
			sandbox.cleanup();
		}
	});

	test("removes a stale launcher first, so an unfinished install is retried", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const launcher = join(sandbox.usrBin, "camunda-modeler");
		try {
			symlinkSync("camunda-modeler-5.52.0-linux-x64/camunda-modeler", launcher);

			const failed = await sandbox.install({ FAIL_AT: "chmod" });

			const output = failed.stdout + failed.stderr;
			assert.strictEqual(failed.status, 1, output);
			assert.match(output, /Could not set up the Camunda Modeler sandbox/);
			assert.ok(!readdirSync(sandbox.usrBin).includes("camunda-modeler"));
			const retry = await sandbox.install({}, "--dry-run");
			assert.match(retry.stdout, /Dry run: would download/, retry.stderr);
		} finally {
			sandbox.cleanup();
		}
	});

	test("updates a managed Linux release and refreshes its desktop registrations", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const installed = addLinuxInstall(sandbox, "5.51.0");
		for (const tool of ["xdg-mime", "xdg-desktop-menu", "xdg-icon-resource"]) {
			sandbox.fakeTool(tool);
		}

		try {
			const dryRun = await sandbox.update(
				{ FAKE_UID: "0" },
				"--dry-run",
				"--json",
			);
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			const preview = parseJson(dryRun);
			assert.strictEqual(preview.command, "modeler update");
			assert.match(String(preview.message), /5\.51\.0.*5\.52\.0/);
			assert.deepStrictEqual(sandbox.toolCalls(), []);

			const updated = await sandbox.update({ FAKE_UID: "0" });
			assert.strictEqual(updated.status, 0, updated.stderr);
			assert.match(updated.stdout, /Updated Camunda Modeler to 5\.52\.0/);
			assert.strictEqual(
				readlinkSync(installed.launcher),
				"camunda-modeler-5.52.0-linux-x64/camunda-modeler",
			);
			assert.ok(!existsSync(installed.installDir));
			assert.ok(
				sandbox
					.toolCalls()
					.includes(
						"/bin/bash -- /usr/bin/camunda-modeler-5.51.0-linux-x64/support/xdg_unregister.sh",
					),
			);
			assert.ok(
				sandbox
					.toolCalls()
					.includes(
						"/bin/bash -- /usr/bin/camunda-modeler-5.52.0-linux-x64/support/xdg_register.sh",
					),
			);

			sandbox.resetToolCalls();
			const current = await sandbox.update({ FAKE_UID: "0" });
			assert.strictEqual(current.status, 0, current.stderr);
			assert.match(current.stdout, /already up to date/);
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	test("preserves the previous Linux release when switching the launcher fails", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const installed = addLinuxInstall(sandbox, "5.51.0");

		try {
			const failed = await sandbox.update({
				FAKE_UID: "0",
				FAIL_AT: "mv",
			});
			assert.strictEqual(failed.status, 1);
			assert.match(
				failed.stdout + failed.stderr,
				/Could not switch camunda-modeler to the updated release/,
			);
			assert.strictEqual(
				readlinkSync(installed.launcher),
				"camunda-modeler-5.51.0-linux-x64/camunda-modeler",
			);
			assert.ok(existsSync(installed.installDir));
			assert.ok(
				!existsSync(join(sandbox.usrBin, "camunda-modeler-5.52.0-linux-x64")),
			);
			assert.ok(
				!existsSync(join(sandbox.usrBin, ".c8ctl-camunda-modeler-update")),
			);
		} finally {
			sandbox.cleanup();
		}
	});

	test("dry-runs and removes a managed Linux release and its file registrations", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const installed = addLinuxInstall(sandbox, "5.52.0");
		for (const tool of ["xdg-mime", "xdg-desktop-menu", "xdg-icon-resource"]) {
			sandbox.fakeTool(tool);
		}

		try {
			const dryRun = await sandbox.uninstall(
				{ FAKE_UID: "0" },
				"--dry-run",
				"--json",
			);
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			const preview = parseJson(dryRun);
			assert.strictEqual(preview.command, "modeler uninstall");
			assert.deepStrictEqual(preview.removalTarget, {
				method: "linux-managed-install",
				path: "/usr/bin/camunda-modeler-5.52.0-linux-x64",
			});
			assert.match(String(preview.message), /would remove/);
			assert.ok(existsSync(installed.installDir));
			assert.ok(existsSync(installed.launcher));
			assert.deepStrictEqual(sandbox.toolCalls(), []);

			const removed = await sandbox.uninstall({ FAKE_UID: "0" });
			assert.strictEqual(removed.status, 0, removed.stderr);
			assert.match(removed.stdout, /Removed Camunda Modeler/);
			assert.ok(!existsSync(installed.installDir));
			assert.ok(!existsSync(installed.launcher));
			assert.ok(
				sandbox
					.toolCalls()
					.includes(
						"/bin/bash -- /usr/bin/camunda-modeler-5.52.0-linux-x64/support/xdg_unregister.sh",
					),
			);
			// The release goes before the launcher, so a failed removal keeps
			// a detectable installation identity for the retry.
			const calls = sandbox.toolCalls();
			const removeDir = calls.indexOf(
				"rm -rf -- /usr/bin/camunda-modeler-5.52.0-linux-x64",
			);
			const removeLauncher = calls.indexOf("rm -f -- /usr/bin/camunda-modeler");
			assert.ok(removeDir !== -1 && removeLauncher !== -1, calls.join("\n"));
			assert.ok(
				removeDir < removeLauncher,
				`release removed before launcher:\n${calls.join("\n")}`,
			);
		} finally {
			sandbox.cleanup();
		}
	});

	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		test(`exits on ${signal} during synchronous Linux uninstallation`, {
			skip: isWindows,
		}, async () => {
			const sandbox = createLinuxSandbox();
			const installed = addLinuxInstall(sandbox, "5.52.0");
			for (const tool of [
				"xdg-mime",
				"xdg-desktop-menu",
				"xdg-icon-resource",
			]) {
				sandbox.fakeTool(tool);
			}
			const pidFile = join(sandbox.home, "unregister.pid");
			const releaseFile = join(sandbox.home, "unregister.release");
			writeFileSync(
				join(installed.installDir, "support", "xdg_unregister.sh"),
				`#!/bin/bash
printf '%s\\n' "$PPID" > "$UNREGISTER_PID_FILE.tmp"
mv "$UNREGISTER_PID_FILE.tmp" "$UNREGISTER_PID_FILE"
while [ ! -e "$UNREGISTER_RELEASE_FILE" ]; do sleep 0.01; done
`,
				{ mode: 0o755 },
			);
			const resultPromise = sandbox.uninstall({
				FAKE_UID: "0",
				UNREGISTER_PID_FILE: pidFile,
				UNREGISTER_RELEASE_FILE: releaseFile,
			});

			try {
				try {
					// The deadline is only a deadlock safety net; the release handshake controls signal timing.
					await waitForCliHandshake(
						resultPromise,
						() => (existsSync(pidFile) ? pidFile : undefined),
						"the synchronous Linux unregistration step",
					);
					const pid = Number(readFileSync(pidFile, "utf8"));
					assert.ok(Number.isInteger(pid) && pid > 0);
					process.kill(pid, signal);
				} finally {
					writeFileSync(releaseFile, "");
				}

				const result = await resultPromise;
				assert.strictEqual(result.timedOut, false, result.stderr);
				assert.notStrictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.signal, signal, result.stderr);
				assert.ok(
					!existsSync(sandbox.lockPath),
					"interrupted uninstall releases its lock",
				);
			} finally {
				try {
					await resultPromise;
				} finally {
					sandbox.cleanup();
				}
			}
		});
	}

	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		test(`re-raises ${signal} after Linux update resumes from archive I/O`, {
			skip: isWindows,
		}, async () => {
			const sandbox = createLinuxSandbox();
			addLinuxInstall(sandbox, "5.51.0");

			try {
				const result = await sandbox.update({
					FAKE_UID: "0",
					SIGNAL_AFTER_ARCHIVE_IO: signal,
				});
				assert.strictEqual(result.timedOut, false, result.stderr);
				assert.notStrictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.signal, signal, result.stderr);
				assert.ok(
					!existsSync(sandbox.lockPath),
					"interrupted update releases its lock",
				);
			} finally {
				sandbox.cleanup();
			}
		});
	}

	test("refuses to update a partially removed Linux installation, but removes it", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const launcher = join(sandbox.usrBin, "camunda-modeler");
		try {
			// The release directory is already gone; only the launcher remains.
			symlinkSync("camunda-modeler-5.52.0-linux-x64/camunda-modeler", launcher);

			const updated = await sandbox.update({ FAKE_UID: "0" });
			assert.strictEqual(updated.status, 1);
			assert.match(updated.stdout + updated.stderr, /partially installed/);

			const removed = await sandbox.uninstall({ FAKE_UID: "0" });
			assert.strictEqual(removed.status, 0, removed.stderr);
			assert.match(removed.stdout, /Removed Camunda Modeler 5\.52\.0/);
			assert.ok(!readdirSync(sandbox.usrBin).includes("camunda-modeler"));
		} finally {
			sandbox.cleanup();
		}
	});

	test("refuses to manage an unmanaged dangling Linux launcher", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		const launcher = join(sandbox.usrBin, "camunda-modeler");
		try {
			symlinkSync("some-other-modeler/camunda-modeler", launcher);

			for (const result of [
				await sandbox.update({ FAKE_UID: "0" }),
				await sandbox.uninstall({ FAKE_UID: "0" }),
			]) {
				assert.strictEqual(result.status, 1);
				assert.match(result.stdout + result.stderr, /not installed by c8ctl/);
			}
		} finally {
			sandbox.cleanup();
		}
	});

	test("fails fast while another Linux lifecycle operation holds the lock", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		addLinuxInstall(sandbox, "5.51.0");
		// This test process is alive, so its lock is never reclaimed.
		writeFileSync(
			sandbox.lockPath,
			JSON.stringify({ pid: process.pid, token: "test" }),
		);

		try {
			for (const result of [
				await sandbox.update({ FAKE_UID: "0" }),
				await sandbox.uninstall({ FAKE_UID: "0" }),
			]) {
				assert.strictEqual(result.status, 1);
				assert.match(
					result.stdout + result.stderr,
					/Another c8ctl Modeler operation is in progress/,
				);
			}
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	test("reclaims a stale Linux lifecycle lock and updates", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		addLinuxInstall(sandbox, "5.51.0");
		// An unparsable owner counts as stale.
		writeFileSync(sandbox.lockPath, "not-a-pid");

		try {
			const updated = await sandbox.update({ FAKE_UID: "0" });
			assert.strictEqual(updated.status, 0, updated.stderr);
			assert.match(updated.stdout, /Updated Camunda Modeler to 5\.52\.0/);
			assert.ok(!existsSync(sandbox.lockPath), "lock released after the run");
		} finally {
			sandbox.cleanup();
		}
	});

	test("fails fast while a stale lifecycle lock is being reclaimed", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		addLinuxInstall(sandbox, "5.51.0");
		// A stale main lock, and a live concurrent reclaimer (this process)
		// holding the reclamation meta-lock.
		writeFileSync(sandbox.lockPath, "not-a-pid");
		writeFileSync(
			sandbox.reclaimLockPath,
			JSON.stringify({ pid: process.pid, token: "test" }),
		);

		try {
			const result = await sandbox.update({ FAKE_UID: "0" });
			assert.strictEqual(result.status, 1);
			assert.match(
				result.stdout + result.stderr,
				/recovering an interrupted run's lock/,
			);
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	test("fails closed on a stale reclamation meta-lock", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		addLinuxInstall(sandbox, "5.51.0");
		try {
			// A killed reclaimer left both locks behind; recovery is manual,
			// never an automatic unlink of a possibly replaced lock.
			writeFileSync(sandbox.lockPath, "not-a-pid");
			writeFileSync(sandbox.reclaimLockPath, "not-a-pid");

			const result = await sandbox.update({ FAKE_UID: "0" });
			assert.strictEqual(result.status, 1);
			assert.match(result.stdout + result.stderr, /remove .+ manually/);
			assert.ok(existsSync(sandbox.lockPath), "stale lock left untouched");
			assert.ok(
				existsSync(sandbox.reclaimLockPath),
				"stale meta-lock left untouched",
			);
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	test("emits a dry-run JSON preview when no update would run", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		try {
			// No installation at all.
			for (const action of ["update", "uninstall"] as const) {
				const result = await sandbox[action](
					{ FAKE_UID: "0" },
					"--dry-run",
					"--json",
				);
				assert.strictEqual(result.status, 0, result.stderr);
				const preview = parseJson(result);
				assert.strictEqual(preview.dryRun, true);
				assert.strictEqual(preview.command, `modeler ${action}`);
				assert.match(String(preview.message), /not installed/);
			}

			// An already current installation.
			addLinuxInstall(sandbox, "5.52.0");
			const current = await sandbox.update(
				{ FAKE_UID: "0" },
				"--dry-run",
				"--json",
			);
			assert.strictEqual(current.status, 0, current.stderr);
			const preview = parseJson(current);
			assert.strictEqual(preview.dryRun, true);
			assert.strictEqual(preview.command, "modeler update");
			assert.match(String(preview.message), /already up to date/);
		} finally {
			sandbox.cleanup();
		}
	});

	test("excludes a concurrent update while an interrupted run held the lock", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		addLinuxInstall(sandbox, "5.51.0");
		const downloadTmp = join(sandbox.home, "download-tmp");
		const pidFile = join(sandbox.home, "download.pid");
		const signalPauseDir = join(sandbox.home, "signal-pause");
		const signalPauseReady = join(signalPauseDir, "ready");
		const releaseSignalPause = join(signalPauseDir, "go");
		mkdirSync(downloadTmp);
		mkdirSync(signalPauseDir);
		// A stale lock from a killed run; the stalled update reclaims it.
		writeFileSync(sandbox.lockPath, "not-a-pid");
		const stalled = sandbox.update({
			FAKE_UID: "0",
			TMPDIR: downloadTmp,
			STALL_RELEASE_INDEX: "1",
			DOWNLOAD_PID_FILE: pidFile,
			INDEX_ABORT_FILE: join(sandbox.home, "index-aborted"),
			PAUSE_AFTER_SIGNAL_DIR: signalPauseDir,
		});

		try {
			await waitForCliHandshake(
				stalled,
				() => (existsSync(pidFile) ? pidFile : undefined),
				"a stalled Modeler release-index request",
			);
			// The stalled run holds the reclaimed lock, so a concurrent update
			// fails fast instead of racing the shared release files.
			const concurrent = await sandbox.update({ FAKE_UID: "0" });
			assert.strictEqual(concurrent.status, 1);
			assert.match(
				concurrent.stdout + concurrent.stderr,
				/Another c8ctl Modeler operation is in progress/,
			);

			process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM");
			await waitForCliHandshake(
				stalled,
				() => (existsSync(signalPauseReady) ? signalPauseReady : undefined),
				"the interrupted Modeler run's cleanup pause",
			);
			const concurrentDuringCleanup = await sandbox.update({
				FAKE_UID: "0",
			});
			assert.strictEqual(
				concurrentDuringCleanup.status,
				1,
				concurrentDuringCleanup.stdout + concurrentDuringCleanup.stderr,
			);
			assert.match(
				concurrentDuringCleanup.stdout + concurrentDuringCleanup.stderr,
				/Another c8ctl Modeler operation is in progress/,
			);
			writeFileSync(releaseSignalPause, "");

			const interrupted = await stalled;
			assert.strictEqual(interrupted.signal, "SIGTERM", interrupted.stderr);
			assert.ok(
				!existsSync(sandbox.lockPath),
				"interrupted run releases the lock",
			);

			const retried = await sandbox.update({ FAKE_UID: "0" });
			assert.strictEqual(retried.status, 0, retried.stderr);
			assert.match(retried.stdout, /Updated Camunda Modeler to 5\.52\.0/);
		} finally {
			writeFileSync(releaseSignalPause, "");
			if (existsSync(pidFile)) {
				try {
					process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM");
				} catch {
					// Already exited.
				}
			}
			await stalled;
			sandbox.cleanup();
		}
	});

	test("serialises an update paused before publishing its lock", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		addLinuxInstall(sandbox, "5.51.0");
		const pauseDir = join(sandbox.home, "pause");
		mkdirSync(pauseDir);
		// A stale lock sends the paused run down the reclamation path.
		writeFileSync(sandbox.lockPath, "not-a-pid");
		const paused = sandbox.update({
			FAKE_UID: "0",
			PAUSE_BEFORE_LOCK_LINK: pauseDir,
		});

		try {
			// The paused run has staged its owner record but not published it,
			// so the lock path is absent — never an empty file a concurrent
			// run could misread as stale.
			await waitForCliHandshake(
				paused,
				() => (existsSync(join(pauseDir, "ready")) ? true : undefined),
				"the paused lock acquisition",
			);
			const concurrent = await sandbox.update({ FAKE_UID: "0" });
			assert.strictEqual(concurrent.status, 0, concurrent.stderr);
			assert.match(concurrent.stdout, /Updated Camunda Modeler to 5\.52\.0/);

			writeFileSync(join(pauseDir, "go"), "");
			const after = await paused;
			assert.strictEqual(after.status, 0, after.stderr);
			assert.match(after.stdout, /already up to date/);
			assert.ok(!existsSync(sandbox.lockPath), "lock released after both runs");
		} finally {
			// Release the paused run even when an assertion failed.
			try {
				writeFileSync(join(pauseDir, "go"), "", { flag: "wx" });
			} catch {
				// Already released.
			}
			await paused;
			sandbox.cleanup();
		}
	});

	test("refuses to manage an unmanaged Linux executable", {
		skip: !isLinux,
	}, async () => {
		const sandbox = createLinuxSandbox();
		sandbox.fakeTool("camunda-modeler");
		try {
			const results = [await sandbox.update(), await sandbox.uninstall()];

			for (const result of results) {
				assert.strictEqual(result.status, 1);
				assert.match(result.stdout + result.stderr, /not installed by c8ctl/);
			}
			assert.deepStrictEqual(sandbox.toolCalls(), []);
		} finally {
			sandbox.cleanup();
		}
	});

	for (const scenario of [
		{ name: "macOS", skip: !isMac, create: createSandbox },
		{ name: "Linux", skip: !isLinux, create: createLinuxSandbox },
		{
			// The update check of a skipped install fetches the index too.
			name: "Skipped managed Linux",
			skip: !isLinux,
			create: () => {
				const sandbox = createLinuxSandbox();
				addLinuxInstall(sandbox, "5.51.0");
				return sandbox;
			},
		},
	]) {
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			test(`${scenario.name} release-index downloads abort on ${signal}`, {
				skip: scenario.skip,
			}, async () => {
				const sandbox = scenario.create();
				const downloadTmp = join(sandbox.home, "download-tmp");
				const pidFile = join(sandbox.home, "download.pid");
				const abortFile = join(sandbox.home, "index-aborted");
				mkdirSync(downloadTmp);
				const resultPromise = sandbox.install({
					TMPDIR: downloadTmp,
					STALL_RELEASE_INDEX: "1",
					DOWNLOAD_PID_FILE: pidFile,
					INDEX_ABORT_FILE: abortFile,
				});
				try {
					await waitForCliHandshake(
						resultPromise,
						() => (existsSync(pidFile) ? pidFile : undefined),
						"a stalled Modeler release-index request",
					);
					const pid = Number(readFileSync(pidFile, "utf8"));
					assert.ok(Number.isInteger(pid) && pid > 0);
					process.kill(pid, signal);

					const result = await resultPromise;
					assert.strictEqual(result.timedOut, false, result.stderr);
					assert.strictEqual(result.status, null, result.stderr);
					assert.strictEqual(result.signal, signal, result.stderr);
					assert.strictEqual(readFileSync(abortFile, "utf8"), "true");
					assert.deepStrictEqual(readdirSync(downloadTmp), []);
				} finally {
					await resultPromise;
					sandbox.cleanup();
				}
			});
		}
	}

	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		test(`preserves an interrupted partial download before exiting on ${signal}`, {
			skip: !isMac,
		}, async () => {
			const sandbox = createSandbox();
			const downloadTmp = join(sandbox.home, "download-tmp");
			const pidFile = join(sandbox.home, "download.pid");
			const archiveName = modelerMacArchiveName("5.52.0", process.arch);
			const archivePath = join(
				sandbox.home,
				"data",
				"downloads",
				"modeler",
				archiveName,
			);
			mkdirSync(downloadTmp);
			const resultPromise = sandbox.install({
				TMPDIR: downloadTmp,
				STALL_DOWNLOAD: "1",
				DOWNLOAD_PID_FILE: pidFile,
			});
			try {
				await waitForCliHandshake(
					resultPromise,
					() =>
						existsSync(archivePath) && statSync(archivePath).size > 0
							? archivePath
							: undefined,
					"a partially written Modeler archive",
				);
				const pid = Number(readFileSync(pidFile, "utf8"));
				assert.ok(Number.isInteger(pid) && pid > 0);
				process.kill(pid, signal);

				const result = await resultPromise;
				assert.strictEqual(result.timedOut, false, result.stderr);
				assert.strictEqual(result.status, null, result.stderr);
				assert.strictEqual(result.signal, signal, result.stderr);
				assert.ok(existsSync(archivePath));
				assert.ok(statSync(archivePath).size > 0);
				assert.strictEqual(
					existsSync(`${archivePath}.resume.json`),
					false,
					"an interrupted response without a validator is not resumable",
				);
				assert.deepStrictEqual(readdirSync(downloadTmp), []);
				assert.deepStrictEqual(readdirSync(sandbox.applicationsRoot), []);
				assert.deepStrictEqual(sandbox.toolCalls(), []);
			} finally {
				await resultPromise;
				sandbox.cleanup();
			}
		});
	}
});
