/**
 * Unit tests for the cluster plugin: stop, PID record and running-cluster ownership
 */

import assert from "node:assert";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	C8RUN_BINARY,
	installNetworkGuard,
	liveSelfRecord,
	mockProcessExecutablePaths,
	plugin,
	READY_THEN_IDLE,
	SIGNATURE_DEADLINE_MS,
	STARTED_STDIO,
	spawnClusterLauncher,
	spawnIdleNode,
	spawnShellLauncher,
	waitForChildStart,
	withUnreachableDownloadCenter,
} from "../utils/cluster-plugin.ts";
import { pollUntil, pollUntilValue } from "../utils/polling.ts";

installNetworkGuard();

describe("Cluster Plugin – live PID record fixture", () => {
	test("waits for a signature after a transient lookup failure", async () => {
		const queriedPids: number[] = [];
		const record = await liveSelfRecord({
			version: "8.8",
			pid: 1234,
			canFingerprint: true,
			signatureOf: (pid) => {
				queriedPids.push(pid);
				return queriedPids.length === 1 ? null : "fixture-start";
			},
		});

		assert.deepStrictEqual(record, {
			version: "8.8",
			pids: [1234],
			signatures: { 1234: "fixture-start" },
		});
		assert.deepStrictEqual(queriedPids, [1234, 1234]);
	});

	test("fails explicitly when the signature acquisition deadline expires", async () => {
		await assert.rejects(
			liveSelfRecord({
				pid: 1234,
				canFingerprint: true,
				signatureOf: () => null,
				timeoutMs: 0,
			}),
			/timed out waiting for process start signature for PID 1234/,
		);
	});

	test("uses an unsigned record only on platforms without fingerprint support", async () => {
		const record = await liveSelfRecord({
			pid: 1234,
			canFingerprint: false,
			signatureOf: () =>
				assert.fail("Unsupported platforms must not query a signature"),
		});
		assert.deepStrictEqual(record, {
			version: "8.9",
			pids: [1234],
			signatures: {},
		});
	});
});

// ---------------------------------------------------------------------------
// deleteVersion
// ---------------------------------------------------------------------------

describe("Cluster Plugin – stop command resolves versions offline", () => {
	let cacheDir: string;
	let previousCacheDir: string | undefined;
	let originalLog: typeof console.log;

	beforeEach(() => {
		// Start cold: earlier tests cache the discovered aliases, which would
		// hide a stop command that queries the Download Center again.
		plugin._resetDynamicAliasCache();
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-stop-offline-"));
		previousCacheDir = process.env.C8RUN_CACHE_DIR;
		process.env.C8RUN_CACHE_DIR = cacheDir;
		originalLog = console.log;
		console.log = () => {};
	});

	afterEach(() => {
		console.log = originalLog;
		if (previousCacheDir === undefined) {
			delete process.env.C8RUN_CACHE_DIR;
		} else {
			process.env.C8RUN_CACHE_DIR = previousCacheDir;
		}
		rmSync(cacheDir, { recursive: true, force: true });
	});

	for (const args of [["stop"], ["stop", "stable"], ["stop", "8.10"]]) {
		test(`cluster ${args.join(" ")} does not query the Download Center`, async () => {
			const fetchCalls = await withUnreachableDownloadCenter(() =>
				plugin.commands.cluster(args),
			);
			assert.strictEqual(
				fetchCalls,
				0,
				"stop must not query the Download Center",
			);
		});
	}
});

// ---------------------------------------------------------------------------
// stopC8Run
// ---------------------------------------------------------------------------

describe("Cluster Plugin – stopC8Run", () => {
	let tempDir: string;
	let captured: string[];
	let originalLog: typeof console.log;
	let originalWarn: typeof console.warn;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		captured = [];
		originalLog = console.log;
		originalWarn = console.warn;
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		console.warn = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		console.log = originalLog;
		console.warn = originalWarn;
	});

	test("returns early with warning when no marker and no running pidfiles", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		await plugin.stopC8Run(config);
		const output = captured.join("\n");
		assert.ok(
			output.includes("No cluster is currently running"),
			"Should warn no cluster running",
		);
	});

	test("scopes saved process signatures to their installed version", {
		skip:
			process.platform === "win32" ||
			!plugin.platformSupportsProcessSignature(),
	}, async () => {
		const staleVersion = "8.10.1";
		const liveVersion = "8.10.5";
		const installDir = join(
			tempDir,
			`c8run-${liveVersion}`,
			`c8run-${liveVersion}`,
		);
		mkdirSync(installDir, { recursive: true });
		const pidfile = join(installDir, "camunda.process");
		const stoppedMarker = join(tempDir, "live-version-stopped");
		const componentLauncher = join(
			installDir,
			"camunda-zeebe-8.10.5",
			"bin",
			"camunda",
		);
		const child = spawnClusterLauncher(componentLauncher);
		let restoreProcessExecutablePaths: (() => void) | undefined;

		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "the live version process must have a PID");
			restoreProcessExecutablePaths = mockProcessExecutablePaths(
				{ [child.pid]: componentLauncher },
				join(tempDir, "mock-bin"),
			);
			const signature = plugin.processStartSignature(child.pid);
			assert.ok(signature, "the live version process must have a signature");
			writeFileSync(pidfile, String(child.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stoppedMarker}"\nkill -TERM ${child.pid}\nwhile kill -0 ${child.pid} 2>/dev/null; do sleep 0.05; done\nrm -f "${pidfile}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			plugin.writeRunningClusterRecord(tempDir, {
				version: staleVersion,
				pids: [child.pid],
				signatures: { [child.pid]: `${signature}-previous` },
			});

			const stoppedVersion = await plugin.stopC8Run({
				cacheDir: tempDir,
				version: staleVersion,
			});

			assert.ok(
				await pollUntil(
					async () => child.exitCode !== null || child.signalCode !== null,
					5000,
					50,
				),
				"the live version process should be stopped",
			);
			assert.equal(
				existsSync(stoppedMarker),
				true,
				"the launcher for the version owning the pidfile must run",
			);
			assert.equal(stoppedVersion, liveVersion);
			assert.equal(existsSync(pidfile), false);
		} finally {
			restoreProcessExecutablePaths?.();
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("reaps a live survivor using its version-scoped signature", {
		skip:
			process.platform === "win32" ||
			!plugin.platformSupportsProcessSignature(),
	}, async () => {
		const child = spawnIdleNode();

		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "the current process must have a PID");
			const signature = plugin.processStartSignature(child.pid);
			assert.ok(signature, "the current process must have a signature");
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.10.1",
				pids: [child.pid],
				signatures: { [child.pid]: `${signature}-previous` },
				pidfileSurvivors: [
					{
						version: "8.10.5",
						pid: child.pid,
						signature,
						signalable: true,
					},
				],
			});

			assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), [child.pid]);
			const stoppedVersion = await plugin.stopC8Run({
				cacheDir: tempDir,
				version: "8.10.1",
			});
			assert.equal(stoppedVersion, "8.10.5");
			assert.ok(
				await pollUntil(
					async () => child.exitCode !== null || child.signalCode !== null,
					5000,
					50,
				),
				"the live survivor should be reaped by its version-scoped signature",
			);
			assert.equal(plugin.readRunningClusterRecord(tempDir), null);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("does not treat a log reader as a cluster process", {
		skip: process.platform === "win32",
	}, async () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const logDir = join(installDir, "log");
		const logFile = join(logDir, "camunda.log");
		const pidfile = join(installDir, "camunda.process");
		const stopMarker = join(tempDir, "log-reader-stop-called");
		mkdirSync(logDir, { recursive: true });
		writeFileSync(logFile, "fixture log\n");

		const child = spawn("tail", ["-f", logFile], { stdio: "ignore" });
		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "the log reader must have a PID");
			writeFileSync(pidfile, String(child.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 100,
					}),
				(error: Error) =>
					error.message.includes("cluster ownership could not be verified") &&
					error.message.includes(`delete: ${pidfile} (PID ${child.pid})`),
			);

			assert.equal(
				existsSync(stopMarker),
				false,
				"a log path under the install directory must not authorize c8run stop",
			);
			assert.equal(plugin.isPidAlive(child.pid), true);
			assert.equal(existsSync(pidfile), true);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("does not authorize an untracked pidfile from a caller-controlled launcher argv[0]", {
		skip: process.platform === "win32",
	}, async () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const pidfile = join(installDir, "camunda.process");
		const launcherPath = join(
			installDir,
			`camunda-zeebe-${version}`,
			"bin",
			"camunda",
		);
		const stopMarker = join(tempDir, "forged-argv0-stop-called");
		mkdirSync(installDir, { recursive: true });

		const child = spawnClusterLauncher(launcherPath);
		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "the stand-in process must have a PID");
			writeFileSync(pidfile, String(child.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 25,
					}),
				/Stop incomplete/,
			);

			assert.strictEqual(
				existsSync(stopMarker),
				false,
				"a spoofed argv[0] must not authorize c8run to consume the pidfile",
			);
			assert.strictEqual(plugin.isPidAlive(child.pid), true);
			assert.strictEqual(existsSync(pidfile), true);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("requires interpreter command lines to name the launcher after argv[0]", () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const pidfile = join(installDir, "connectors.process");
		const launcherPath = join(
			installDir,
			`connectors-${version}`,
			"bin",
			"connectors",
		);
		const componentPath =
			process.platform === "win32" ? `${launcherPath}.bat` : launcherPath;
		const interpreterPath =
			process.platform === "win32"
				? "C:\\Windows\\System32\\cmd.exe"
				: "/bin/sh";
		const entry = { path: pidfile };
		const interpreterOption = process.platform === "win32" ? "/c" : "-c";

		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreterPath,
				[componentPath, interpreterOption, "echo forged"],
				entry,
				version,
			),
			false,
			"a forged argv[0] must not prove the interpreter is running the launcher",
		);
		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreterPath,
				`"${componentPath}" ${interpreterOption} "echo forged"`,
				entry,
				version,
			),
			false,
			"a flattened forged argv[0] must not prove the interpreter is running the launcher",
		);

		const actualCommandLine =
			process.platform === "win32"
				? [interpreterPath, "/d", "/s", "/c", `"${componentPath}"`]
				: [interpreterPath, componentPath];
		const actualFlattenedCommandLine =
			process.platform === "win32"
				? `${interpreterPath} /d /s /c "${componentPath}"`
				: `${interpreterPath} "${componentPath}"`;

		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreterPath,
				actualCommandLine,
				entry,
				version,
			),
			true,
			"an exact component script entrypoint remains valid",
		);
		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreterPath,
				actualFlattenedCommandLine,
				entry,
				version,
			),
			true,
			"the flattened exact component script entrypoint remains valid",
		);
	});

	test("recognizes Camunda JVM descendants only with the distribution classpath", () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const entry = { path: join(installDir, "camunda.process") };
		const classpath = join(componentDir, "lib", "*");

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp "${classpath}" io.camunda.application.StandaloneCamunda`,
				entry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp "${classpath}" com.example.Worker`,
				entry,
				version,
			),
			false,
		);
		for (const backslashClasspath of [
			`"${componentDir}/lib\\*"`,
			`${componentDir}/lib\\*`,
		]) {
			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					`java -cp ${backslashClasspath} io.camunda.application.StandaloneCamunda`,
					entry,
					version,
				),
				true,
				"a Windows separator before the classpath wildcard is not a main class",
			);
		}
		const spacedInstallDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const spacedComponentDir = join(
			spacedInstallDir,
			`camunda-zeebe-${version}`,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					join(spacedComponentDir, "lib", "*"),
					"-Dloader.path=/opt/unrelated",
					"io.camunda.application.StandaloneCamunda",
				],
				{ path: join(spacedInstallDir, "camunda.process") },
				version,
			),
			true,
		);
	});

	test("recognizes flattened JVM classpaths with spaces without matching JVM properties", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const camundaEntry = { path: join(installDir, "camunda.process") };
		const connectorsEntry = { path: join(installDir, "connectors.process") };
		const camundaClasspath = join(componentDir, "lib", "*");
		const connectorsClasspath = join(installDir, "*");
		const mainClass = "io.camunda.application.StandaloneCamunda";

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} ${mainClass}`,
				camundaEntry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${connectorsClasspath} io.camunda.connector.runtime.app.ConnectorRuntimeApplication`,
				connectorsEntry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar -Dloader.path=${camundaClasspath} ${mainClass}`,
				camundaEntry,
				version,
			),
			false,
		);
	});

	test("preserves Java main-class case while normalizing Windows paths", () => {
		const originalPlatform = os.platform;
		try {
			os.platform = () => "win32";
			syncBuiltinESMExports();

			const version = "8.10.1";
			const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
			const entry = { path: join(installDir, "connectors.process") };
			const classpath = join(installDir, "*").toUpperCase();

			for (const mainClass of [
				"io.camunda.connector.runtime.app.ConnectorRuntimeApplication",
				"org.springframework.boot.loader.launch.PropertiesLauncher",
			]) {
				assert.strictEqual(
					plugin.commandLineIncludesClusterLauncher(
						`java -cp "${classpath}" ${mainClass}`,
						entry,
						version,
					),
					true,
					`${mainClass} must retain its case during Windows path normalization`,
				);
			}
		} finally {
			os.platform = originalPlatform;
			syncBuiltinESMExports();
		}
	});

	test("preserves launch parsing when Windows path normalization expands Unicode", () => {
		const originalPlatform = os.platform;
		try {
			os.platform = () => "win32";
			syncBuiltinESMExports();

			const version = "8.10.1";
			const installDir = join(
				tempDir,
				`cache-\u0130\u0130\u0130`,
				`c8run-${version}`,
			);
			const entry = { path: join(installDir, "connectors.process") };
			const classpath = join(installDir, "*").toUpperCase();

			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					`java -cp "${classpath}" io.camunda.connector.runtime.app.ConnectorRuntimeApplication`,
					entry,
					version,
				),
				true,
			);
		} finally {
			os.platform = originalPlatform;
			syncBuiltinESMExports();
		}
	});

	test("rejects class-name lookalikes embedded in flattened JVM properties", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const camundaEntry = { path: join(installDir, "camunda.process") };
		const connectorsEntry = { path: join(installDir, "connectors.process") };
		const camundaClasspath = join(componentDir, "lib", "*");
		const connectorsClasspath = join(installDir, "*");
		const camundaMainClass = "io.camunda.application.StandaloneCamunda";
		const connectorsMainClass =
			"io.camunda.connector.runtime.app.ConnectorRuntimeApplication";

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} -Dlabel=launching ${camundaMainClass} com.example.Worker`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${connectorsClasspath} -Dlabel=launching ${connectorsMainClass} com.example.Worker`,
				connectorsEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -Dlabel=launching -cp ${camundaClasspath} ${camundaMainClass}`,
				camundaEntry,
				version,
			),
			true,
		);
		for (const quote of ['"', "'"]) {
			const propertyArgument = `-Dfoo:${quote}x -cp ${camundaClasspath}${quote}`;
			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					`java ${propertyArgument} ${camundaMainClass}`,
					camundaEntry,
					version,
				),
				false,
				"flattened JVM properties must not make quoted options look like argv",
			);
			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					["java", propertyArgument, camundaMainClass],
					camundaEntry,
					version,
				),
				false,
				"the flattened representation must agree with the original argv",
			);
		}
		for (const fixture of [
			{
				entry: camundaEntry,
				classpath: camundaClasspath,
				mainClass: camundaMainClass,
			},
			{
				entry: connectorsEntry,
				classpath: connectorsClasspath,
				mainClass: connectorsMainClass,
			},
		]) {
			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					`java -cp /opt/worker.jar:/-Dloader.path:${fixture.classpath} ${fixture.mainClass}`,
					fixture.entry,
					version,
				),
				false,
				"a distribution path embedded in flattened JVM property text is not classpath evidence",
			);
		}
	});

	test("requires a matching Java class launch target", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const camundaEntry = { path: join(installDir, "camunda.process") };
		const connectorsEntry = { path: join(installDir, "connectors.process") };
		const camundaClasspath = join(componentDir, "lib", "*");
		const connectorsClasspath = join(installDir, "*");
		const javaExecutable = join(
			tempDir,
			"java with spaces",
			"bin",
			process.platform === "win32" ? "java.exe" : "java",
		);

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					camundaClasspath,
					"com.example.Worker",
					"io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} com.example.Worker io.camunda.application.StandaloneCamunda`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					javaExecutable,
					"-cp",
					camundaClasspath,
					"com.example.Worker io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} "com.example.Worker io.camunda.application.StandaloneCamunda"`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					connectorsClasspath,
					"com.example.Worker",
					"io.camunda.connector.runtime.app.ConnectorRuntimeApplication",
				],
				connectorsEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${connectorsClasspath} com.example.Worker io.camunda.connector.runtime.app.ConnectorRuntimeApplication`,
				connectorsEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					"/opt/unrelated/app.jar",
					"com.example.Worker",
					camundaClasspath,
					"io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar com.example.Worker ${camundaClasspath} io.camunda.application.StandaloneCamunda`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					camundaClasspath,
					"-p",
					"io.camunda.application.StandaloneCamunda",
					"com.example.Worker",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} -p io.camunda.application.StandaloneCamunda com.example.Worker`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					camundaClasspath,
					"--source",
					"17",
					"io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} --source 17 io.camunda.application.StandaloneCamunda`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					camundaClasspath,
					"-jar",
					"worker.jar",
					"io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} -jar worker.jar io.camunda.application.StandaloneCamunda`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"node",
					"-cp",
					camundaClasspath,
					"io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`node -cp ${camundaClasspath} io.camunda.application.StandaloneCamunda`,
				camundaEntry,
				version,
			),
			false,
		);
	});

	test("requires launcher paths to appear at a command entrypoint", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentBin = join(
			installDir,
			`camunda-zeebe-${version}`,
			"bin",
			"camunda",
		);
		const entry = { path: join(installDir, "camunda.process") };

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				["java", "-cp", "/opt/worker.jar", "com.example.Worker", componentBin],
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/worker.jar com.example.Worker ${componentBin}`,
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`"${componentBin}"`,
				entry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				["sh", componentBin],
				entry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				["cmd.exe", "/d", "/s", "/c", `"${componentBin}.bat"`],
				entry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`cmd.exe /d /s /c ""${componentBin}.bat""`,
				entry,
				version,
			),
			true,
		);
	});

	test("accepts Linux argv arrays for Java process ownership", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const javaExecutable = join(
			tempDir,
			"java with spaces",
			"bin",
			process.platform === "win32" ? "java.exe" : "java",
		);
		const cases = [
			{
				entry: { path: join(installDir, "camunda.process") },
				classpath: join(componentDir, "lib", "*"),
				mainClass: "io.camunda.application.StandaloneCamunda",
			},
			{
				entry: { path: join(installDir, "connectors.process") },
				classpath: join(installDir, "*"),
				mainClass:
					"io.camunda.connector.runtime.app.ConnectorRuntimeApplication",
			},
		];

		for (const fixture of cases) {
			const commandLine = [
				javaExecutable,
				"-cp",
				fixture.classpath,
				fixture.mainClass,
			];
			assert.strictEqual(
				plugin.processExecutableMatchesClusterLauncher(
					javaExecutable,
					commandLine,
					fixture.entry,
					version,
				),
				true,
			);
			const forgedArgv = [
				`java -cp "${fixture.classpath}" ${fixture.mainClass}`,
				"-jar",
				"/opt/worker.jar",
			];
			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					forgedArgv,
					fixture.entry,
					version,
				),
				false,
				"argv[0] must not be parsed as Java launch arguments",
			);
			assert.strictEqual(
				plugin.processExecutableMatchesClusterLauncher(
					javaExecutable,
					forgedArgv,
					fixture.entry,
					version,
				),
				false,
				"caller-controlled argv[0] must not prove Java process ownership",
			);
		}
	});

	test("rejects ambiguous flattened JVM command lines on Darwin and BSD", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const javaExecutable = join(tempDir, "bin", "java");
		const entry = { path: join(installDir, "camunda.process") };
		const classpath = join(componentDir, "lib", "*");
		const commandLines = [
			`java -cp "${classpath}" ` +
				"io.camunda.application.StandaloneCamunda -jar /opt/worker.jar",
			`java -cp "${classpath}" ` +
				"io.camunda.application.StandaloneCamunda com.example.Worker",
		];
		const originalPlatform = os.platform;

		try {
			for (const platform of ["darwin", "freebsd"] as const) {
				os.platform = () => platform;
				syncBuiltinESMExports();
				for (const commandLine of commandLines) {
					assert.strictEqual(
						plugin.processExecutableMatchesClusterLauncher(
							javaExecutable,
							commandLine,
							entry,
							version,
						),
						false,
						`${platform} flattened argv cannot prove Java process ownership`,
					);
				}
			}
		} finally {
			os.platform = originalPlatform;
			syncBuiltinESMExports();
		}
	});

	test("recognizes the c8run Camunda JVM from its launch identity on Darwin", {
		skip: process.platform === "win32",
	}, () => {
		const version = "8.10.5";
		const realCache = join(tempDir, "real-cache");
		const linkedCache = join(tempDir, "linked-cache");
		const installDir = join(realCache, `c8run-${version}`, `c8run-${version}`);
		mkdirSync(installDir, { recursive: true });
		symlinkSync(realCache, linkedCache);
		const componentDir = join(
			realpathSync(installDir),
			`camunda-zeebe-${version}`,
		);
		const entry = {
			path: join(
				linkedCache,
				`c8run-${version}`,
				`c8run-${version}`,
				"camunda.process",
			),
			pid: 4242,
			version,
		};
		const javaExecutable = "/opt/homebrew/opt/openjdk@21/bin/java";
		const launch = (pid: number, home: string) =>
			`${javaExecutable} -Xms512m -classpath ${componentDir}/config:${componentDir}/lib/* ` +
			`-Dapp.name=camunda -Dapp.pid=${pid} -Dapp.repo=${componentDir}/lib ` +
			`-Dapp.home=${home} -Dbasedir=${home} ` +
			"io.camunda.application.StandaloneCamunda --spring.config.additional-location=x";
		const originalPlatform = os.platform;

		try {
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			const matches = (commandLine: string) =>
				plugin.processExecutableMatchesClusterLauncher(
					javaExecutable,
					commandLine,
					entry,
					version,
				);
			assert.strictEqual(matches(launch(4242, componentDir)), true);
			assert.strictEqual(
				matches(launch(4243, componentDir)),
				false,
				"a reused PID carries another app.pid",
			);
			assert.strictEqual(
				matches(launch(4242, join(tempDir, "other"))),
				false,
				"app.home must be this version's component dir",
			);
			assert.strictEqual(
				matches(
					`${javaExecutable} -cp x "-Dapp.pid=4242 -Dapp.home=${componentDir}" Main`,
				),
				false,
				"quoted text cannot forge the launch identity",
			);
		} finally {
			os.platform = originalPlatform;
			syncBuiltinESMExports();
		}
	});

	test("requires a supported interpreter and exact component script entrypoint", () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const componentBin = join(
			installDir,
			`camunda-zeebe-${version}`,
			"bin",
			"camunda",
		);
		const entry = { path: join(installDir, "camunda.process") };
		const windows = process.platform === "win32";
		const interpreter = windows
			? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe")
			: "/bin/sh";
		const scriptPath = windows ? `${componentBin}.bat` : componentBin;
		const commandLine = windows
			? [interpreter, "/d", "/s", "/c", `"${scriptPath}"`]
			: [interpreter, componentBin];

		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreter,
				commandLine,
				entry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				process.execPath,
				[componentBin, "-e", "setInterval(() => {}, 1e9)"],
				entry,
				version,
			),
			false,
			"a forged argv[0] must not make Node look like a component interpreter",
		);
		const originalPlatform = os.platform;
		try {
			os.platform = () => "win32";
			syncBuiltinESMExports();
			assert.strictEqual(
				plugin.processExecutableMatchesClusterLauncher(
					"C:\\Windows\\System32\\cmd.exe",
					[
						"C:\\Windows\\System32\\cmd.exe",
						"/d",
						"/s",
						"/c",
						`"${componentBin}.bat"`,
					],
					entry,
					version,
				),
				true,
			);
			assert.strictEqual(
				plugin.processExecutableMatchesClusterLauncher(
					"C:\\Windows\\System32\\cmd.exe",
					[
						"C:\\Windows\\System32\\cmd.exe",
						"/d",
						"/s",
						"/c",
						`"${componentBin}-unrelated.bat"`,
					],
					entry,
					version,
				),
				false,
			);
		} finally {
			os.platform = originalPlatform;
			syncBuiltinESMExports();
		}
		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreter,
				[interpreter, `${componentBin}-unrelated`],
				entry,
				version,
			),
			false,
		);
	});

	test("does not treat a JVM property as a Java classpath", () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const entry = { path: join(installDir, "camunda.process") };
		const mainClass = "io.camunda.application.StandaloneCamunda";
		const classpathProperty = `-Dloader.path=${join(componentDir, "lib")}`;

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				["java", "-cp", classpathProperty, mainClass],
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${classpathProperty} ${mainClass}`,
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -Dmessage="value -cp ${join(componentDir, "lib")}" -cp /opt/unrelated/app.jar ${mainClass}`,
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${join(componentDir, "lib")} -Dmessage="value ${mainClass}" com.example.Worker`,
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					join(componentDir, "lib"),
					`-Dmessage=value ${mainClass}`,
					"com.example.Worker",
				],
				entry,
				version,
			),
			false,
		);
	});

	test("ignores JVM properties after the classpath when checking ownership", () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const connectorsComponentDir = join(installDir, `connectors-${version}`);
		const mainClass =
			"org.springframework.boot.loader.launch.PropertiesLauncher";

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar -Dloader.path=${join(componentDir, "lib")} ${mainClass}`,
				{ path: join(installDir, "camunda.process") },
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar -Dloader.path=${join(installDir, "*")} ${mainClass}`,
				{ path: join(installDir, "connectors.process") },
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar -Dloader.path=${join(componentDir, "bin", "camunda")} ${mainClass}`,
				{ path: join(installDir, "camunda.process") },
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar -Dloader.path=${join(connectorsComponentDir, "bin", "connectors")} ${mainClass}`,
				{ path: join(installDir, "connectors.process") },
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					"",
					`-Dloader.path=${join(componentDir, "lib")}`,
					mainClass,
				],
				{ path: join(installDir, "camunda.process") },
				version,
			),
			false,
		);
	});

	test("stops Connectors and Camunda processes from launcher/classpath metadata", {
		skip: process.platform === "win32",
	}, async () => {
		const version = "8.10.1";
		const stalePid = 999_999_999;
		assert.equal(plugin.isPidAlive(stalePid), false);

		for (const fixture of [
			{ id: "connectors", component: "connectors", kind: "connectors" },
			{ id: "camunda-batch", component: "camunda", kind: "batch" },
			{ id: "camunda-java", component: "camunda", kind: "camunda-classpath" },
		] as const) {
			const cacheDir = join(tempDir, fixture.id);
			const installDir = join(cacheDir, `c8run-${version}`, `c8run-${version}`);
			const pidfile = join(installDir, `${fixture.component}.process`);
			const stopMarker = join(cacheDir, "stop-called");
			mkdirSync(installDir, { recursive: true });
			const componentDir = join(installDir, `camunda-zeebe-${version}`);
			const camundaClasspath = join(componentDir, "lib", "*");

			const commandLineArgs =
				fixture.kind === "connectors"
					? [
							"-XX:-UseBASE64Intrinsics",
							"-cp",
							`${join(installDir, "*")}${delimiter}${join(installDir, "custom_connectors", "*")}`,
							"org.springframework.boot.loader.launch.PropertiesLauncher",
							`--spring.config.additional-location=${join(installDir, "connectors-application.properties")}`,
						]
					: fixture.kind === "batch"
						? [join(componentDir, "bin", "camunda.bat")]
						: [
								"-cp",
								camundaClasspath,
								"io.camunda.application.StandaloneCamunda",
							];
			const processTitle =
				fixture.kind === "batch"
					? join(componentDir, "bin", "camunda.bat")
					: `java ${commandLineArgs.join(" ")}`;
			if (fixture.kind === "camunda-classpath") {
				mkdirSync(join(componentDir, "lib"), { recursive: true });
			}
			const child = spawn(
				process.execPath,
				[
					"-e",
					`process.title = ${JSON.stringify(processTitle)}; ${READY_THEN_IDLE}`,
				],
				{ stdio: STARTED_STDIO },
			);
			let restoreProcessExecutablePaths: (() => void) | undefined;

			try {
				await waitForChildStart(child);
				assert.ok(child.pid, `${fixture.id} must have a PID`);
				assert.ok(
					await pollUntil(
						async () => {
							const commandLine = execFileSync(
								"ps",
								["-o", "command=", "-p", String(child.pid)],
								{ encoding: "utf-8" },
							);
							return (
								child.exitCode === null &&
								child.signalCode === null &&
								commandLine.trim() === processTitle &&
								(!plugin.platformSupportsProcessSignature() ||
									plugin.processStartSignature(child.pid) !== null)
							);
						},
						5000,
						50,
					),
					`${fixture.id} command line must reach its simulated process title before stop`,
				);
				const executablePath =
					fixture.kind === "batch"
						? join(componentDir, "bin", "camunda")
						: join(cacheDir, "mock-java", "bin", "java");
				restoreProcessExecutablePaths = mockProcessExecutablePaths(
					{ [child.pid]: executablePath },
					join(cacheDir, "mock-bin"),
				);
				const observedCommandLine = execFileSync(
					"ps",
					["-o", "command=", "-p", String(child.pid)],
					{ encoding: "utf-8" },
				).trim();
				assert.ok(
					plugin.commandLineIncludesClusterLauncher(
						observedCommandLine,
						{ path: pidfile },
						version,
					),
					`${fixture.id} command line must establish cluster ownership: ${observedCommandLine}`,
				);
				writeFileSync(pidfile, `${stalePid}\n${child.pid}`);
				assert.deepStrictEqual(plugin.collectPidfilePids(cacheDir), [
					stalePid,
					child.pid,
				]);
				writeFileSync(
					join(installDir, C8RUN_BINARY),
					`#!/bin/sh\ntouch "${stopMarker}"\nkill -TERM ${child.pid}\nwhile kill -0 ${child.pid} 2>/dev/null; do sleep 0.05; done\nrm -f "${pidfile}"\nexit 0\n`,
					{ mode: 0o755 },
				);
				assert.strictEqual(
					plugin.findC8RunBinaryPath({ cacheDir, version }),
					join(installDir, C8RUN_BINARY),
				);

				assert.strictEqual(
					await plugin.stopC8Run({ cacheDir, version }, false, {
						timeoutMs: 5000,
					}),
					version,
				);
				assert.equal(
					existsSync(stopMarker),
					true,
					`${fixture.id} launcher must be invoked`,
				);
				assert.ok(
					await pollUntil(
						async () => child.exitCode !== null || child.signalCode !== null,
						5000,
						50,
					),
					`${fixture.id} process must be stopped`,
				);
				assert.equal(existsSync(pidfile), false);
			} finally {
				restoreProcessExecutablePaths?.();
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});

	test("retires an unsigned pidfile after its process exits", async () => {
		const version = "8.10.1";
		const pid = 987_654_321;
		assert.equal(plugin.isPidAlive(pid), false);

		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const pidfile = join(installDir, "camunda.process");
		mkdirSync(installDir, { recursive: true });
		writeFileSync(pidfile, String(pid));
		plugin.writeRunningClusterRecord(tempDir, {
			version,
			pids: [],
			pidfileSurvivors: [{ version, pid, signature: null, signalable: false }],
		});

		await plugin.stopC8Run({ cacheDir: tempDir, version });

		assert.equal(existsSync(pidfile), false);
		assert.equal(plugin.readRunningClusterRecord(tempDir), null);
	});

	test("returns early even when installed versions exist but no marker and no running pidfiles", async () => {
		// Create an installed version directory (but no marker, no running processes)
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });

		const config = { cacheDir: tempDir, version: "8.8" };
		await plugin.stopC8Run(config);
		const output = captured.join("\n");
		assert.ok(
			output.includes("No cluster is currently running"),
			"Should warn no cluster running",
		);
		assert.ok(!output.includes("Stopping"), "Should not attempt to stop");
	});

	test("cleans up stale markers and returns early when marker exists but no processes running", async () => {
		// Simulate stale marker left behind after a crash
		writeFileSync(join(tempDir, "cluster.active"), "");
		writeFileSync(join(tempDir, "cluster.version"), "8.8.1");

		const config = { cacheDir: tempDir, version: "8.8" };
		const result = await plugin.stopC8Run(config);

		const output = captured.join("\n");
		assert.ok(
			output.includes("stale marker"),
			"Should warn about stale marker",
		);
		assert.ok(!output.includes("Stopping"), "Should not attempt to stop");
		// Marker files should be cleaned up
		assert.ok(
			!existsSync(join(tempDir, "cluster.active")),
			"Active marker should be removed",
		);
		assert.ok(
			!existsSync(join(tempDir, "cluster.version")),
			"Version marker should be removed",
		);
		// Return value should carry the version so stop --purge can proceed
		assert.strictEqual(
			result,
			"8.8.1",
			"Should return the stale version so stop --purge can purge it",
		);
	});

	test("incomplete stop keeps the recorded custom port while a tracked process survives", async () => {
		// Stand in for a cluster process that cannot be confirmed stopped: record
		// the test process's OWN pid with a matching signature, so it is genuinely
		// live-recorded, and reapClusterProcesses' self-protection (targets.delete(
		// process.pid)) guarantees it survives the stop — the same shape as a real
		// EPERM survivor, without relying on permissions.
		writeFileSync(join(tempDir, "cluster.active"), "running");
		writeFileSync(join(tempDir, "cluster.version"), "8.9");
		writeFileSync(join(tempDir, "cluster.port"), "9091");
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());

		await assert.rejects(
			() => plugin.stopC8Run({ cacheDir: tempDir, version: "8.9" }),
			/Stop incomplete/,
		);

		// The survivor is still tracked, so the port record must survive too —
		// otherwise `cluster status` would advertise the default port for the
		// still-running custom-port cluster.
		assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		assert.notStrictEqual(plugin.readRunningClusterRecord(tempDir), null);
	});

	test("complete stop removes the recorded custom port", async () => {
		// A real child that CAN be reaped (matching signature), so stop completes.
		const child = spawnIdleNode();
		await waitForChildStart(child);

		try {
			assert.ok(child.pid, "spawned child must have a PID");
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.9");
			writeFileSync(join(tempDir, "cluster.port"), "9091");
			plugin.writeRunningClusterRecord(
				tempDir,
				await liveSelfRecord({ pid: child.pid }),
			);

			const stoppedVersion = await plugin.stopC8Run({
				cacheDir: tempDir,
				version: "8.9",
			});

			assert.strictEqual(stoppedVersion, "8.9");
			assert.ok(
				await pollUntil(async () => !plugin.isPidAlive(child.pid), 5000, 50),
				"cluster process should exit after stop",
			);
			// Port record and durable PID record are gone once nothing survives.
			assert.strictEqual(plugin.readClusterPort(tempDir), 8080);
			assert.strictEqual(existsSync(join(tempDir, "cluster.port")), false);
			assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("fails when another live version survives the first successful stop", {
		skip: process.platform === "win32",
	}, async () => {
		const requestedDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
		const survivorDir = join(tempDir, "c8run-8.10.2", "c8run-8.10.2");
		const stoppedChild = spawnClusterLauncher(
			join(requestedDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
		);
		const survivor = spawnClusterLauncher(
			join(survivorDir, "camunda-zeebe-8.10.2", "bin", "camunda"),
		);

		try {
			await Promise.all(
				[stoppedChild, survivor].map((child) => waitForChildStart(child)),
			);
			assert.ok(stoppedChild.pid, "requested version process must have a PID");
			assert.ok(survivor.pid, "second version process must have a PID");

			mkdirSync(requestedDir, { recursive: true });
			mkdirSync(survivorDir, { recursive: true });
			const secondStopMarker = join(tempDir, "second-version-stopped");
			writeFileSync(
				join(requestedDir, "camunda.process"),
				String(stoppedChild.pid),
			);
			writeFileSync(
				join(requestedDir, C8RUN_BINARY),
				`#!/bin/sh\nkill -TERM ${stoppedChild.pid}\nwhile kill -0 ${stoppedChild.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(survivorDir, "camunda.process"), String(survivor.pid));
			writeFileSync(
				join(survivorDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${secondStopMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.10.1");
			writeFileSync(join(tempDir, "cluster.port"), "9091");

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version: "8.10.1" }, false, {
						timeoutMs: 1000,
					}),
				(error: unknown) => {
					assert.ok(error instanceof Error);
					assert.match(error.message, new RegExp(String(survivor.pid)));
					return true;
				},
			);
			assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
			assert.strictEqual(existsSync(secondStopMarker), false);
			assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		} finally {
			for (const child of [stoppedChild, survivor]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});

	test("keeps an unverified pidfile survivor non-signalable on retry", {
		skip: process.platform === "win32",
	}, async () => {
		const version = "8.10.1";
		const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
		const survivor = spawnClusterLauncher(
			join(installDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
		);

		try {
			await waitForChildStart(survivor);
			assert.ok(survivor.pid, "pidfile-only process must have a PID");

			const pidfile = join(installDir, "camunda.process");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(survivor.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\nrm -f "${pidfile}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), version);
			writeFileSync(join(tempDir, "cluster.port"), "9091");
			assert.deepStrictEqual(
				plugin.readRunningClusterRecord(tempDir)?.pids,
				[],
				"the pidfile has no durable ownership record before stop",
			);
			const signature = plugin.processStartSignature(survivor.pid);
			assert.ok(
				signature || !plugin.platformSupportsProcessSignature(),
				"fingerprinting platforms must capture the survivor's identity",
			);

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 100,
					}),
				/Stop incomplete/,
			);

			assert.strictEqual(
				existsSync(pidfile),
				true,
				"an unverified launcher must not let c8run consume the pidfile",
			);
			assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
			assert.deepStrictEqual(
				plugin.readRunningClusterRecord(tempDir)?.pidfileSurvivors,
				[
					{
						version,
						pid: survivor.pid,
						signature: signature ?? null,
						signalable: false,
					},
				],
			);
			assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
			assert.strictEqual(plugin.hasRunningClusterPidfiles(tempDir), true);
			assert.strictEqual(
				plugin.isVersionInstanceRunning(tempDir, version),
				true,
			);

			await assert.rejects(
				() => plugin.stopC8Run({ cacheDir: tempDir, version }),
				/Stop incomplete/,
			);
			assert.strictEqual(
				plugin.isPidAlive(survivor.pid),
				true,
				"a later stop must not signal a process that has no trusted ownership record",
			);
			assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		} finally {
			if (survivor.pid && plugin.isPidAlive(survivor.pid)) {
				try {
					process.kill(survivor.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("does not pass an unverified survivor pidfile to c8run when its signature is unavailable", {
		skip: process.platform === "win32",
	}, async () => {
		const replacement = spawnIdleNode();
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;

		try {
			await waitForChildStart(replacement);
			assert.ok(replacement.pid, "replacement process must have a PID");

			const pid = replacement.pid;
			const version = "8.10.1";
			const mockBinDir = join(tempDir, "mock-bin");
			const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const pidfile = join(installDir, "camunda.process");
			const signatureAvailable = join(tempDir, "signature-available");
			const stopStarted = join(tempDir, "stop-started");
			mkdirSync(mockBinDir, { recursive: true });
			mkdirSync(installDir, { recursive: true });
			writeFileSync(
				join(mockBinDir, "ps"),
				`#!/bin/sh\nif [ -f "${signatureAvailable}" ]; then\n  printf '%s\\n' 'Mon Jan 1 00:00:00 2020 /cluster'\n  exit 0\nfi\nexit 1\n`,
				{ mode: 0o755 },
			);
			writeFileSync(signatureAvailable, "");
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			process.env.PATH = originalPath
				? `${mockBinDir}${delimiter}${originalPath}`
				: mockBinDir;

			const currentSignature = plugin.processStartSignature(pid);
			assert.ok(
				currentSignature,
				"the replacement process must be identifiable",
			);
			const previousSignature = `${currentSignature}-previous-process`;
			rmSync(signatureAvailable);
			writeFileSync(pidfile, String(pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopStarted}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			plugin.writeRunningClusterRecord(tempDir, {
				version,
				pids: [pid],
				signatures: { [pid]: currentSignature },
			});
			assert.deepStrictEqual(
				plugin.liveRecordedPids(tempDir),
				[pid],
				"trusted PID records retain their liveness fallback",
			);
			plugin.writeRunningClusterRecord(tempDir, {
				version,
				pids: [],
				pidfileSurvivors: [
					{ version, pid, signature: previousSignature, signalable: false },
				],
			});
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), version);
			writeFileSync(join(tempDir, "cluster.port"), "9091");

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 100,
					}),
				/Stop incomplete/,
			);

			assert.strictEqual(
				existsSync(stopStarted),
				false,
				"c8run must not consume pidfiles while a survivor identity is unavailable",
			);
			assert.strictEqual(plugin.isPidAlive(pid), true);
			assert.strictEqual(existsSync(pidfile), true);
			assert.deepStrictEqual(
				plugin.readRunningClusterRecord(tempDir)?.pidfileSurvivors,
				[{ version, pid, signature: previousSignature, signalable: false }],
				"the unresolved survivor and its original signature must be retained",
			);
			assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		} finally {
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
			os.platform = originalPlatform;
			syncBuiltinESMExports();
			if (replacement.pid && plugin.isPidAlive(replacement.pid)) {
				try {
					process.kill(replacement.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("does not signal a replacement process from a mismatched unverified pidfile", {
		skip:
			process.platform === "win32" ||
			!plugin.platformSupportsProcessSignature(),
	}, async () => {
		const replacement = spawnIdleNode();

		try {
			await waitForChildStart(replacement);
			assert.ok(replacement.pid, "replacement process must have a PID");
			const pid = replacement.pid;
			const signature = await pollUntilValue(
				async () => plugin.processStartSignature(pid) || undefined,
				SIGNATURE_DEADLINE_MS,
				100,
				`process start signature for PID ${pid}`,
			);
			const version = "8.10.1";
			const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const pidfile = join(installDir, "camunda.process");
			const stopStarted = join(tempDir, "stop-started");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopStarted}"\nkill -TERM ${pid}\nexit 0\n`,
				{ mode: 0o755 },
			);
			plugin.writeRunningClusterRecord(tempDir, {
				version,
				pids: [],
				pidfileSurvivors: [
					{
						version,
						pid,
						signature: `${signature}-previous-process`,
						signalable: false,
					},
				],
			});
			assert.strictEqual(
				plugin.hasRunningClusterPidfiles(tempDir),
				false,
				"a reused PID must not make its old pidfile look live",
			);
			assert.strictEqual(
				plugin.isVersionInstanceRunning(tempDir, version),
				false,
				"version liveness must reject the mismatched survivor identity",
			);

			await plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
				timeoutMs: 100,
			});
			if (existsSync(stopStarted)) {
				await pollUntil(async () => !plugin.isPidAlive(pid), 2000, 25);
			}

			assert.strictEqual(
				plugin.isPidAlive(pid),
				true,
				"retry must not signal the process that reused the recorded PID",
			);
			assert.strictEqual(existsSync(stopStarted), false);
			assert.strictEqual(existsSync(pidfile), false);
			assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		} finally {
			if (replacement.pid && plugin.isPidAlive(replacement.pid)) {
				try {
					process.kill(replacement.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	for (const durableIdentity of ["absent", "signatureless"] as const) {
		test(`does not pass a pre-snapshot reused PID from a ${durableIdentity} identity to c8run`, {
			skip: process.platform === "win32",
		}, async () => {
			const replacement = spawnIdleNode();

			try {
				await waitForChildStart(replacement);
				assert.ok(replacement.pid, "replacement process must have a PID");

				const pid = replacement.pid;
				const version = "8.10.1";
				const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
				const pidfile = join(installDir, "camunda.process");
				const stopStarted = join(tempDir, "stop-started");
				mkdirSync(installDir, { recursive: true });
				writeFileSync(pidfile, String(pid));
				writeFileSync(
					join(installDir, C8RUN_BINARY),
					`#!/bin/sh\ntouch "${stopStarted}"\nkill -TERM ${pid}\nexit 0\n`,
					{ mode: 0o755 },
				);
				writeFileSync(join(tempDir, "cluster.active"), "running");
				writeFileSync(join(tempDir, "cluster.version"), version);
				if (durableIdentity === "signatureless") {
					plugin.writeRunningClusterRecord(tempDir, {
						version,
						pids: [pid],
						signatures: {},
					});
				}

				assert.strictEqual(
					plugin.readRunningClusterRecord(tempDir)?.signatures?.[pid],
					undefined,
					"the reused PID must have no trusted signature from an earlier start",
				);
				assert.ok(
					plugin.processStartSignature(pid),
					"the reused PID must have a current process signature at the first snapshot",
				);

				await assert.rejects(
					() =>
						plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
							timeoutMs: 25,
						}),
					/could not be safely reaped/,
				);

				assert.strictEqual(
					existsSync(stopStarted),
					false,
					"c8run must not consume a pidfile whose live PID has no ownership proof",
				);
				assert.strictEqual(
					plugin.isPidAlive(pid),
					true,
					"the unrelated process that reused the PID must remain alive",
				);
				assert.strictEqual(existsSync(pidfile), true);
			} finally {
				if (replacement.pid && plugin.isPidAlive(replacement.pid)) {
					try {
						process.kill(replacement.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		});
	}

	test("reconciles post-stop pidfile scans with the attempted process identity", {
		skip: process.platform === "win32",
	}, async () => {
		const replacement = spawnIdleNode();
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;
		let restoreProcessExecutablePaths: (() => void) | undefined;

		try {
			await waitForChildStart(replacement);
			assert.ok(replacement.pid, "replacement process must have a PID");

			const mockBinDir = join(tempDir, "mock-bin");
			const reuseMarker = join(tempDir, "pid-reused");
			const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const pidfile = join(installDir, "camunda.process");
			mkdirSync(mockBinDir, { recursive: true });
			mkdirSync(installDir, { recursive: true });
			writeFileSync(
				join(mockBinDir, "ps"),
				`#!/bin/sh\nif [ "$2" = "command=" ]; then\n  printf '%s\\n' '${installDir}/camunda-zeebe-8.10.1/bin/camunda'\n  exit 0\nfi\nif [ -f "${reuseMarker}" ]; then\n  printf '%s\\n' 'Tue Jan 2 00:00:00 2020 /replacement'\nelse\n  printf '%s\\n' 'Mon Jan 1 00:00:00 2020 /cluster'\nfi\n`,
				{ mode: 0o755 },
			);
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			process.env.PATH = originalPath
				? `${mockBinDir}${delimiter}${originalPath}`
				: mockBinDir;
			restoreProcessExecutablePaths = mockProcessExecutablePaths(
				{
					[replacement.pid]: join(
						installDir,
						"camunda-zeebe-8.10.1",
						"bin",
						"camunda",
					),
				},
				mockBinDir,
			);

			const version = "8.10.1";
			writeFileSync(pidfile, String(replacement.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${reuseMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), version);

			const stoppedVersion = await plugin.stopC8Run(
				{ cacheDir: tempDir, version },
				false,
				{ timeoutMs: 25 },
			);

			assert.strictEqual(stoppedVersion, version);
			assert.strictEqual(
				plugin.isPidAlive(replacement.pid),
				true,
				"stop must not signal the process that reused the PID",
			);
			assert.strictEqual(existsSync(pidfile), false);
			assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		} finally {
			restoreProcessExecutablePaths?.();
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
			os.platform = originalPlatform;
			syncBuiltinESMExports();
			if (replacement.pid && plugin.isPidAlive(replacement.pid)) {
				try {
					process.kill(replacement.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("blocks retrying an unsigned pidfile survivor while its launcher remains available", {
		skip: process.platform === "win32",
	}, async () => {
		const survivor = spawnIdleNode();
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;

		try {
			await waitForChildStart(survivor);
			assert.ok(survivor.pid, "pidfile-only process must have a PID");
			const version = "8.10.1";
			const mockBinDir = join(tempDir, "mock-bin");
			const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
			const pidfile = join(installDir, "camunda.process");
			const signatureAvailable = join(tempDir, "signature-available");
			const stopStarted = join(tempDir, "stop-started");
			mkdirSync(mockBinDir, { recursive: true });
			mkdirSync(installDir, { recursive: true });
			writeFileSync(
				join(mockBinDir, "ps"),
				`#!/bin/sh\nif [ -f "${signatureAvailable}" ]; then\n  printf '%s\\n' 'Mon Jan 1 00:00:00 2020 /replacement'\n  exit 0\nfi\nexit 1\n`,
				{ mode: 0o755 },
			);
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			process.env.PATH = originalPath
				? `${mockBinDir}${delimiter}${originalPath}`
				: mockBinDir;

			writeFileSync(pidfile, String(survivor.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopStarted}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), version);
			assert.strictEqual(
				plugin.processStartSignature(survivor.pid),
				null,
				"the fixture must leave the live process without a verifiable signature",
			);

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 25,
					}),
				/could not be safely reaped/,
			);
			assert.strictEqual(
				existsSync(stopStarted),
				false,
				"c8run must not consume a pidfile without a verifiable process identity",
			);
			assert.deepStrictEqual(
				plugin.readRunningClusterRecord(tempDir)?.pidfileSurvivors,
				[
					{
						version,
						pid: survivor.pid,
						signature: null,
						signalable: false,
					},
				],
			);
			assert.strictEqual(existsSync(pidfile), true);

			writeFileSync(signatureAvailable, "");
			assert.ok(
				plugin.processStartSignature(survivor.pid),
				"the retry fixture must make the replacement identity available",
			);
			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 25,
					}),
				/could not be safely reaped/,
			);

			assert.strictEqual(
				existsSync(stopStarted),
				false,
				"a retry must not pass the unsigned survivor pidfile to c8run",
			);
			assert.strictEqual(existsSync(pidfile), true);
			assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
		} finally {
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
			os.platform = originalPlatform;
			syncBuiltinESMExports();
			if (survivor.pid && plugin.isPidAlive(survivor.pid)) {
				try {
					process.kill(survivor.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("revalidates later-version pidfiles against the captured identity before launch", {
		skip: process.platform === "win32",
	}, async () => {
		const first = spawnIdleNode();
		const second = spawnIdleNode();
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;
		let restoreProcessExecutablePaths: (() => void) | undefined;

		try {
			await Promise.all(
				[first, second].map((child) => waitForChildStart(child)),
			);
			assert.ok(first.pid, "first-version process must have a PID");
			assert.ok(second.pid, "later-version process must have a PID");

			const firstVersion = "8.10.1";
			const secondVersion = "8.10.2";
			const mockBinDir = join(tempDir, "mock-bin");
			const firstInstallDir = join(
				tempDir,
				`c8run-${firstVersion}`,
				`c8run-${firstVersion}`,
			);
			const secondInstallDir = join(
				tempDir,
				`c8run-${secondVersion}`,
				`c8run-${secondVersion}`,
			);
			const firstPidfile = join(firstInstallDir, "camunda.process");
			const secondPidfile = join(secondInstallDir, "camunda.process");
			const reuseMarker = join(tempDir, "pid-reused");
			const secondStopMarker = join(tempDir, "second-version-stopped");
			mkdirSync(mockBinDir, { recursive: true });
			mkdirSync(firstInstallDir, { recursive: true });
			mkdirSync(secondInstallDir, { recursive: true });
			writeFileSync(
				join(mockBinDir, "ps"),
				`#!/bin/sh\nif [ "$2" = "command=" ]; then\n  if [ "$4" = "${first.pid}" ]; then\n    printf '%s\\n' '${firstInstallDir}/camunda-zeebe-8.10.1/bin/camunda'\n  else\n    printf '%s\\n' '${secondInstallDir}/camunda-zeebe-8.10.2/bin/camunda'\n  fi\n  exit 0\nfi\nif [ "$4" = "${second.pid}" ] && [ -f "${reuseMarker}" ]; then\n  printf '%s\\n' 'Tue Jan 2 00:00:00 2020 /replacement'\nelse\n  printf '%s\\n' 'Mon Jan 1 00:00:00 2020 /cluster'\nfi\n`,
				{ mode: 0o755 },
			);
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			process.env.PATH = originalPath
				? `${mockBinDir}${delimiter}${originalPath}`
				: mockBinDir;
			restoreProcessExecutablePaths = mockProcessExecutablePaths(
				{
					[first.pid]: join(
						firstInstallDir,
						"camunda-zeebe-8.10.1",
						"bin",
						"camunda",
					),
					[second.pid]: join(
						secondInstallDir,
						"camunda-zeebe-8.10.2",
						"bin",
						"camunda",
					),
				},
				mockBinDir,
			);
			const originalSecondSignature = plugin.processStartSignature(second.pid);
			assert.ok(
				originalSecondSignature,
				"the initial PID identity must be captured",
			);

			writeFileSync(firstPidfile, String(first.pid));
			writeFileSync(secondPidfile, String(second.pid));
			writeFileSync(
				join(firstInstallDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${reuseMarker}"\nrm -f "${firstPidfile}"\nkill -TERM ${first.pid}\nwhile kill -0 ${first.pid} 2>/dev/null; do sleep 0.05; done\nexit 1\n`,
				{ mode: 0o755 },
			);
			writeFileSync(
				join(secondInstallDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${secondStopMarker}"\nkill -TERM ${second.pid}\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), firstVersion);

			await assert.rejects(
				() =>
					plugin.stopC8Run(
						{ cacheDir: tempDir, version: firstVersion },
						false,
						{ timeoutMs: 100 },
					),
				/Stop command failed with code 1/,
			);

			assert.notStrictEqual(
				plugin.processStartSignature(second.pid),
				originalSecondSignature,
				"the fixture must change the saved PID identity during the first stop",
			);
			assert.strictEqual(existsSync(secondStopMarker), false);
			assert.strictEqual(
				existsSync(secondPidfile),
				false,
				"a pidfile proven to refer to a replacement process must be retired",
			);
			assert.strictEqual(
				plugin.isPidAlive(second.pid),
				true,
				"the replacement process must not be signalled by the later launcher",
			);
		} finally {
			restoreProcessExecutablePaths?.();
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
			os.platform = originalPlatform;
			syncBuiltinESMExports();
			for (const child of [first, second]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});

	test("keeps a pidfile survivor unverified when a stale record tracks another PID", {
		skip: process.platform === "win32",
	}, async () => {
		const staleProcess = spawnIdleNode();
		const survivor = spawnIdleNode();

		try {
			await Promise.all(
				[staleProcess, survivor].map((child) => waitForChildStart(child)),
			);
			assert.ok(staleProcess.pid, "stale recorded process must have a PID");
			assert.ok(survivor.pid, "pidfile survivor must have a PID");

			const staleRecord = await liveSelfRecord({
				version: "8.9",
				pid: staleProcess.pid,
			});
			const staleExit = new Promise<void>((resolveExit) => {
				staleProcess.once("exit", () => resolveExit());
			});
			staleProcess.kill("SIGKILL");
			await staleExit;
			plugin.writeRunningClusterRecord(tempDir, staleRecord);

			const version = "8.10.1";
			const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
			const pidfile = join(installDir, "camunda.process");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(survivor.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\nrm -f "${pidfile}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.9");

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version: "8.9" }, false, {
						timeoutMs: 100,
					}),
				/Stop incomplete/,
			);
			assert.strictEqual(
				plugin.readRunningClusterRecord(tempDir)?.version,
				"8.9",
				"the live pidfile survivor should not replace the stale record version",
			);
			const record = plugin.readRunningClusterRecord(tempDir);
			assert.ok(record);
			const trackedSurvivor = record.pidfileSurvivors.find(
				(entry: { pid: number }) => entry.pid === survivor.pid,
			);
			assert.ok(trackedSurvivor);
			assert.strictEqual(trackedSurvivor.signalable, false);
			assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);

			await assert.rejects(
				() =>
					plugin.stopC8Run({
						cacheDir: tempDir,
						version: "8.9",
					}),
				/Stop incomplete/,
			);
			assert.strictEqual(
				plugin.isPidAlive(survivor.pid),
				true,
				"a stale record must not grant ownership of a different pidfile process",
			);
		} finally {
			for (const child of [staleProcess, survivor]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});

	test("does not select a purge version when reaped survivors span versions", async () => {
		const first = spawnIdleNode();
		const second = spawnIdleNode();

		try {
			await Promise.all(
				[first, second].map((child) => waitForChildStart(child)),
			);
			assert.ok(first.pid, "first survivor must have a PID");
			assert.ok(second.pid, "second survivor must have a PID");

			const [firstRecord, secondRecord] = await Promise.all([
				liveSelfRecord({ version: "8.10.1", pid: first.pid }),
				liveSelfRecord({ version: "8.10.2", pid: second.pid }),
			]);
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.9",
				pids: [],
				signatures: {},
				pidfileSurvivors: [
					{
						version: firstRecord.version,
						pid: first.pid,
						signature: firstRecord.signatures[first.pid] ?? null,
						signalable: true,
					},
					{
						version: secondRecord.version,
						pid: second.pid,
						signature: secondRecord.signatures[second.pid] ?? null,
						signalable: true,
					},
				],
			});

			const stoppedVersion = await plugin.stopC8Run({
				cacheDir: tempDir,
				version: "8.9",
			});

			assert.strictEqual(
				stoppedVersion,
				null,
				"stopping survivors from multiple versions must not pick one purge target",
			);
			assert.ok(
				await pollUntil(
					async () =>
						!plugin.isPidAlive(first.pid) && !plugin.isPidAlive(second.pid),
					5000,
					50,
				),
				"all version-attributed survivors should be reaped",
			);
		} finally {
			for (const child of [first, second]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});

	test("adds pidfile survivor recovery without replacing an existing live record", {
		skip: process.platform === "win32",
	}, async () => {
		const survivor = spawnIdleNode();

		try {
			await waitForChildStart(survivor);
			assert.ok(survivor.pid, "pidfile-only process must have a PID");
			const signature = plugin.processStartSignature(survivor.pid);

			const version = "8.10.1";
			const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const pidfile = join(installDir, "camunda.process");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(survivor.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\nrm -f "${pidfile}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), version);
			writeFileSync(join(tempDir, "cluster.port"), "9091");
			const existingRecord = await liveSelfRecord({ version: "8.9" });
			existingRecord.pids.push(survivor.pid);
			plugin.writeRunningClusterRecord(tempDir, existingRecord);

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 100,
					}),
				/Stop incomplete/,
			);

			const record = plugin.readRunningClusterRecord(tempDir);
			assert.strictEqual(record.version, existingRecord.version);
			assert.deepStrictEqual(record.pids, existingRecord.pids);
			assert.deepStrictEqual(record.signatures, existingRecord.signatures);
			assert.deepStrictEqual(
				record.pidfileSurvivors,
				plugin.platformSupportsProcessSignature()
					? [
							{
								version,
								pid: survivor.pid,
								signature,
								signalable: false,
							},
						]
					: [],
			);
			assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		} finally {
			if (survivor.pid && plugin.isPidAlive(survivor.pid)) {
				try {
					process.kill(survivor.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	for (const requestedVersion of ["8.10.5", "8.10"]) {
		test(`stops the live pidfile version when ${requestedVersion} is requested`, {
			skip: process.platform === "win32",
		}, async () => {
			const runningBinaryDir = join(tempDir, "c8run-8.10.5", "c8run-8.10.5");
			const child = spawnClusterLauncher(
				join(runningBinaryDir, "camunda-zeebe-8.10.5", "bin", "camunda"),
			);
			let restoreProcessExecutablePaths: (() => void) | undefined;
			await waitForChildStart(child);

			try {
				assert.ok(child.pid, "spawned child must have a PID");
				const idleBinaryDir = join(tempDir, "c8run-8.10", "c8run-8.10.10");
				mkdirSync(idleBinaryDir, { recursive: true });
				mkdirSync(runningBinaryDir, { recursive: true });
				const idleStopMarker = join(tempDir, "idle-version-stopped");
				writeFileSync(
					join(idleBinaryDir, C8RUN_BINARY),
					`#!/bin/sh\ntouch "${idleStopMarker}"\nexit 0\n`,
					{ mode: 0o755 },
				);
				writeFileSync(
					join(runningBinaryDir, "camunda.process"),
					String(child.pid),
				);
				writeFileSync(
					join(runningBinaryDir, C8RUN_BINARY),
					`#!/bin/sh\nkill -TERM ${child.pid}\nwhile kill -0 ${child.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
					{ mode: 0o755 },
				);
				restoreProcessExecutablePaths = mockProcessExecutablePaths(
					{
						[child.pid]: join(
							runningBinaryDir,
							"camunda-zeebe-8.10.5",
							"bin",
							"camunda",
						),
					},
					join(tempDir, "mock-bin"),
				);

				let stopped: unknown;
				const fetchCalls = await withUnreachableDownloadCenter(async () => {
					stopped = await plugin.stopC8Run({
						cacheDir: tempDir,
						version: requestedVersion,
					});
				});
				assert.strictEqual(
					fetchCalls,
					0,
					"stop must not query the Download Center",
				);

				assert.strictEqual(
					stopped,
					"8.10.5",
					"the version with the live pidfile should be returned",
				);
				assert.ok(
					await pollUntil(async () => !plugin.isPidAlive(child.pid), 5000, 50),
					"the live cluster process should exit after stop",
				);
				assert.strictEqual(
					existsSync(idleStopMarker),
					false,
					"an idle version's no-op stop must not be run",
				);
			} finally {
				restoreProcessExecutablePaths?.();
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		});
	}

	test("recovers a rolling install from its patch-version component launcher", {
		skip:
			process.platform === "win32" ||
			!plugin.platformSupportsProcessSignature(),
	}, async () => {
		const version = "8.10";
		const installedBuild = "8.10.10";
		const installDir = join(
			tempDir,
			`c8run-${version}`,
			`c8run-${installedBuild}`,
		);
		const componentLauncher = join(
			installDir,
			`camunda-zeebe-${installedBuild}`,
			"bin",
			"camunda",
		);
		const pidfile = join(installDir, "camunda.process");
		const stopMarker = join(tempDir, "rolling-build-stopped");
		mkdirSync(dirname(componentLauncher), { recursive: true });
		writeFileSync(componentLauncher, "", { mode: 0o755 });

		const child = spawnClusterLauncher(componentLauncher);

		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "spawned child must have a PID");
			const pid = child.pid;
			plugin.writeRunningClusterRecord(
				tempDir,
				await liveSelfRecord({ version, pid }),
			);

			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopMarker}"\nkill -TERM ${pid}\nwhile kill -0 ${pid} 2>/dev/null; do sleep 0.05; done\nrm -f "${pidfile}"\nexit 0\n`,
				{ mode: 0o755 },
			);

			const stopped = await plugin.stopC8Run({
				cacheDir: tempDir,
				version,
			});

			assert.strictEqual(stopped, version);
			assert.strictEqual(existsSync(stopMarker), true);
			assert.ok(
				await pollUntil(async () => !plugin.isPidAlive(pid), 5000, 50),
				"the live process from the rolling install should exit after stop",
			);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("does not reap unverified or PID-reused pidfile survivor identities", async () => {
		const survivor = spawnIdleNode();

		try {
			await waitForChildStart(survivor);
			assert.ok(survivor.pid, "survivor process must have a PID");
			const version = "8.9";
			const signature = plugin.processStartSignature(survivor.pid);
			plugin.writeRunningClusterRecord(tempDir, {
				version,
				pids: [],
				pidfileSurvivors: [
					{
						version,
						pid: survivor.pid,
						signature: signature ? `${signature}-reused` : null,
						signalable: false,
					},
				],
			});

			assert.deepStrictEqual(
				plugin.readRunningClusterRecord(tempDir)?.pidfileSurvivors,
				[
					{
						version,
						pid: survivor.pid,
						signature: signature ? `${signature}-reused` : null,
						signalable: false,
					},
				],
			);
			if (signature && plugin.platformSupportsProcessSignature()) {
				assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
				assert.strictEqual(
					await plugin.reapClusterProcesses(tempDir),
					0,
					"a PID with a mismatched signature must not be reaped",
				);
				assert.strictEqual(plugin.isPidAlive(survivor.pid), true);

				plugin.writeRunningClusterRecord(tempDir, {
					version,
					pids: [],
					pidfileSurvivors: [
						{
							version,
							pid: survivor.pid,
							signature: null,
							signalable: false,
						},
					],
				});
				assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
				assert.strictEqual(
					plugin.hasRunningClusterPidfiles(tempDir),
					true,
					"an unverified live PID must remain tracked without becoming a kill target",
				);
				assert.strictEqual(
					plugin.isVersionInstanceRunning(tempDir, version),
					true,
				);
				assert.strictEqual(await plugin.reapClusterProcesses(tempDir), 0);
				assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
				await assert.rejects(
					() => plugin.stopC8Run({ cacheDir: tempDir, version }),
					/could not be safely reaped/,
				);
				assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
			} else {
				assert.strictEqual(
					plugin.platformSupportsProcessSignature(),
					false,
					"supported platforms must capture the survivor signature",
				);
				assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
				assert.strictEqual(
					await plugin.reapClusterProcesses(tempDir),
					0,
					"an unverified pidfile survivor is never a reaper target",
				);
				assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
				assert.strictEqual(plugin.hasRunningClusterPidfiles(tempDir), true);
				await assert.rejects(
					() => plugin.stopC8Run({ cacheDir: tempDir, version }),
					/could not be safely reaped/,
				);
			}
		} finally {
			if (survivor.pid && plugin.isPidAlive(survivor.pid)) {
				try {
					process.kill(survivor.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("fails when a pidfile-only process survives later stop and reaper successes", {
		skip: process.platform === "win32",
	}, async () => {
		const firstVersionDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
		const secondVersionDir = join(tempDir, "c8run-8.10.2", "c8run-8.10.2");
		const survivor = spawnShellLauncher(
			join(firstVersionDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
		);
		const stoppedByNextVersion = spawnShellLauncher(
			join(secondVersionDir, "camunda-zeebe-8.10.2", "bin", "camunda"),
		);
		const orphan = spawnIdleNode();

		try {
			await Promise.all(
				[survivor, stoppedByNextVersion, orphan].map((child) =>
					waitForChildStart(child),
				),
			);
			assert.ok(survivor.pid, "pidfile-only process must have a PID");
			assert.ok(
				stoppedByNextVersion.pid,
				"second-version process must have a PID",
			);
			assert.ok(orphan.pid, "orphan process must have a PID");

			mkdirSync(firstVersionDir, { recursive: true });
			mkdirSync(secondVersionDir, { recursive: true });
			writeFileSync(
				join(firstVersionDir, "camunda.process"),
				String(survivor.pid),
			);
			writeFileSync(
				join(firstVersionDir, C8RUN_BINARY),
				"#!/bin/sh\nexit 0\n",
				{ mode: 0o755 },
			);
			writeFileSync(
				join(secondVersionDir, "camunda.process"),
				String(stoppedByNextVersion.pid),
			);
			writeFileSync(
				join(secondVersionDir, C8RUN_BINARY),
				`#!/bin/sh\nkill -TERM ${stoppedByNextVersion.pid}\nwhile kill -0 ${stoppedByNextVersion.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.10.1");
			writeFileSync(join(tempDir, "cluster.port"), "9091");
			plugin.writeRunningClusterRecord(
				tempDir,
				await liveSelfRecord({ version: "8.9", pid: orphan.pid }),
			);

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version: "8.10.1" }, false, {
						timeoutMs: 100,
					}),
				/Stop incomplete: .*pidfile.*process.*could not be safely reaped/,
			);
			assert.ok(
				await pollUntil(
					async () => !plugin.isPidAlive(stoppedByNextVersion.pid),
					5000,
					50,
				),
				"the later version stop should still terminate its process",
			);
			assert.ok(
				await pollUntil(async () => !plugin.isPidAlive(orphan.pid), 5000, 50),
				"orphan cleanup should still terminate the recorded process",
			);
			assert.strictEqual(
				plugin.isPidAlive(survivor.pid),
				true,
				"the pidfile-only process must remain alive",
			);
			assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		} finally {
			for (const child of [survivor, stoppedByNextVersion, orphan]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});

	for (const failedStop of [
		{ name: "nonzero exit", script: "#!/bin/sh\nexit 1\n" },
		{
			name: "spawn error",
			script: "#!/c8ctl-test-missing-c8run-interpreter\nexit 0\n",
		},
	]) {
		test(`rejects a surviving pidfile after a ${failedStop.name} and later stop success`, {
			skip: process.platform === "win32",
		}, async () => {
			const firstVersionDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const secondVersionDir = join(tempDir, "c8run-8.10.2", "c8run-8.10.2");
			const survivor = spawnClusterLauncher(
				join(firstVersionDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
			);
			const nextVersion = spawnClusterLauncher(
				join(secondVersionDir, "camunda-zeebe-8.10.2", "bin", "camunda"),
			);
			let restoreProcessExecutablePaths: (() => void) | undefined;

			try {
				await Promise.all(
					[survivor, nextVersion].map((child) => waitForChildStart(child)),
				);
				assert.ok(survivor.pid, "first version process must have a PID");
				assert.ok(nextVersion.pid, "second version process must have a PID");
				restoreProcessExecutablePaths = mockProcessExecutablePaths(
					{
						[survivor.pid]: join(
							firstVersionDir,
							"camunda-zeebe-8.10.1",
							"bin",
							"camunda",
						),
						[nextVersion.pid]: join(
							secondVersionDir,
							"camunda-zeebe-8.10.2",
							"bin",
							"camunda",
						),
					},
					join(tempDir, "mock-bin"),
				);

				mkdirSync(firstVersionDir, { recursive: true });
				mkdirSync(secondVersionDir, { recursive: true });
				writeFileSync(
					join(firstVersionDir, "camunda.process"),
					String(survivor.pid),
				);
				writeFileSync(join(firstVersionDir, C8RUN_BINARY), failedStop.script, {
					mode: 0o755,
				});
				writeFileSync(
					join(secondVersionDir, "camunda.process"),
					String(nextVersion.pid),
				);
				writeFileSync(
					join(secondVersionDir, C8RUN_BINARY),
					`#!/bin/sh\nkill -TERM ${nextVersion.pid}\nwhile kill -0 ${nextVersion.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
					{ mode: 0o755 },
				);
				writeFileSync(join(tempDir, "cluster.active"), "running");
				writeFileSync(join(tempDir, "cluster.version"), "8.10.1");

				await assert.rejects(
					() => plugin.stopC8Run({ cacheDir: tempDir, version: "8.10.1" }),
					(error: unknown) => {
						assert.ok(error instanceof Error);
						assert.match(
							error.message,
							/Stop incomplete: .*pidfile.*process.*could not be safely reaped/,
						);
						if (failedStop.name === "spawn error") {
							assert.match(error.message, /ENOENT/);
						}
						return true;
					},
				);
				assert.ok(
					await pollUntil(
						async () => !plugin.isPidAlive(nextVersion.pid),
						5000,
						50,
					),
					"the later version stop should terminate its process",
				);
				assert.strictEqual(
					plugin.isPidAlive(survivor.pid),
					true,
					"the first version's pidfile-only process must remain alive",
				);
			} finally {
				restoreProcessExecutablePaths?.();
				for (const child of [survivor, nextVersion]) {
					if (child.pid && plugin.isPidAlive(child.pid)) {
						try {
							process.kill(child.pid, "SIGKILL");
						} catch {
							// already gone
						}
					}
				}
			}
		});
	}

	for (const failedStop of [
		{ name: "nonzero exit", script: "#!/bin/sh\nexit 1\n" },
		{
			name: "spawn error",
			script: "#!/c8ctl-test-missing-c8run-interpreter\nexit 0\n",
		},
	]) {
		test(`rescans pidfiles created after a ${failedStop.name}`, {
			skip: process.platform === "win32",
		}, async () => {
			const firstVersionDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const secondVersionDir = join(tempDir, "c8run-8.10.2", "c8run-8.10.2");
			const original = spawnClusterLauncher(
				join(firstVersionDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
			);
			const survivor = spawnClusterLauncher(
				join(firstVersionDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
			);
			const nextVersion = spawnClusterLauncher(
				join(secondVersionDir, "camunda-zeebe-8.10.2", "bin", "camunda"),
			);
			const secondStopStarted = join(tempDir, "second-stop-started");
			const releaseSecondStop = join(tempDir, "release-second-stop");
			let stopError: unknown;
			let stopPromise: Promise<void> | undefined;
			let restoreProcessExecutablePaths: (() => void) | undefined;

			try {
				await Promise.all(
					[original, survivor, nextVersion].map((child) =>
						waitForChildStart(child),
					),
				);
				assert.ok(original.pid, "first version process must have a PID");
				assert.ok(survivor.pid, "late pidfile process must have a PID");
				assert.ok(nextVersion.pid, "second version process must have a PID");
				restoreProcessExecutablePaths = mockProcessExecutablePaths(
					{
						[original.pid]: join(
							firstVersionDir,
							"camunda-zeebe-8.10.1",
							"bin",
							"camunda",
						),
						[nextVersion.pid]: join(
							secondVersionDir,
							"camunda-zeebe-8.10.2",
							"bin",
							"camunda",
						),
					},
					join(tempDir, "mock-bin"),
				);

				const originalPidfile = join(firstVersionDir, "camunda.process");
				const latePidfile = join(firstVersionDir, "late.process");
				mkdirSync(firstVersionDir, { recursive: true });
				mkdirSync(secondVersionDir, { recursive: true });
				writeFileSync(originalPidfile, String(original.pid));
				writeFileSync(join(firstVersionDir, C8RUN_BINARY), failedStop.script, {
					mode: 0o755,
				});
				writeFileSync(
					join(secondVersionDir, "camunda.process"),
					String(nextVersion.pid),
				);
				writeFileSync(
					join(secondVersionDir, C8RUN_BINARY),
					`#!/bin/sh\ntouch "${secondStopStarted}"\nwhile [ ! -f "${releaseSecondStop}" ]; do sleep 0.01; done\nkill -TERM ${nextVersion.pid}\nwhile kill -0 ${nextVersion.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
					{ mode: 0o755 },
				);
				writeFileSync(join(tempDir, "cluster.active"), "running");
				writeFileSync(join(tempDir, "cluster.version"), "8.10.1");

				stopPromise = plugin
					.stopC8Run({ cacheDir: tempDir, version: "8.10.1" }, false, {
						timeoutMs: 1000,
					})
					.then(
						() => {},
						(error: unknown) => {
							stopError = error;
						},
					);
				assert.ok(
					await pollUntil(async () => existsSync(secondStopStarted), 5000, 25),
					"the later version stop must start after the first failure",
				);
				const originalExit = new Promise<void>((resolveExit) => {
					original.once("exit", () => resolveExit());
				});
				original.kill("SIGTERM");
				await originalExit;
				writeFileSync(latePidfile, String(survivor.pid));
				writeFileSync(releaseSecondStop, "continue");
				await stopPromise;

				assert.ok(
					stopError instanceof Error,
					"stop must fail when a live pidfile appears after the initial snapshot",
				);
				assert.match(stopError.message, /Stop incomplete/);
				assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
				const recovered = plugin.readRunningClusterRecord(tempDir);
				assert.ok(recovered);
				const trackedSurvivor = recovered.pidfileSurvivors.find(
					(entry: { pid: number }) => entry.pid === survivor.pid,
				);
				assert.ok(trackedSurvivor, "the late process must remain tracked");
				assert.strictEqual(
					trackedSurvivor.signalable,
					false,
					"a late pidfile must not confer reaper ownership",
				);
				assert.ok(
					!plugin.liveRecordedPids(tempDir).includes(survivor.pid),
					"the late process must not become a reaper target",
				);
			} finally {
				if (!existsSync(releaseSecondStop)) {
					writeFileSync(releaseSecondStop, "continue");
				}
				if (stopPromise) await stopPromise;
				restoreProcessExecutablePaths?.();
				for (const child of [original, survivor, nextVersion]) {
					if (child.pid && plugin.isPidAlive(child.pid)) {
						try {
							process.kill(child.pid, "SIGKILL");
						} catch {
							// already gone
						}
					}
				}
			}
		});
	}

	test("continues after a reused PID makes c8run stop a no-op", {
		skip: process.platform === "win32",
	}, async () => {
		const runningBinaryDir = join(tempDir, "c8run-8.10.5", "c8run-8.10.5");
		const unrelatedChild = spawnIdleNode();
		const clusterChild = spawnClusterLauncher(
			join(runningBinaryDir, "camunda-zeebe-8.10.5", "bin", "camunda"),
		);
		let restoreProcessExecutablePaths: (() => void) | undefined;

		try {
			await Promise.all(
				[unrelatedChild, clusterChild].map((child) => waitForChildStart(child)),
			);
			assert.ok(unrelatedChild.pid, "unrelated child must have a PID");
			assert.ok(clusterChild.pid, "cluster child must have a PID");
			restoreProcessExecutablePaths = mockProcessExecutablePaths(
				{
					[clusterChild.pid]: join(
						runningBinaryDir,
						"camunda-zeebe-8.10.5",
						"bin",
						"camunda",
					),
				},
				join(tempDir, "mock-bin"),
			);
			const currentSignature = plugin.processStartSignature(unrelatedChild.pid);
			assert.ok(currentSignature, "unrelated child should have a signature");

			const staleBinaryDir = join(tempDir, "c8run-8.10", "c8run-8.10.10");
			mkdirSync(staleBinaryDir, { recursive: true });
			mkdirSync(runningBinaryDir, { recursive: true });
			const staleStopMarker = join(tempDir, "stale-version-stopped");
			const stalePidfile = join(staleBinaryDir, "camunda.process");
			writeFileSync(stalePidfile, String(unrelatedChild.pid));
			writeFileSync(
				join(staleBinaryDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${staleStopMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(
				join(runningBinaryDir, "camunda.process"),
				String(clusterChild.pid),
			);
			writeFileSync(
				join(runningBinaryDir, C8RUN_BINARY),
				`#!/bin/sh\nkill -TERM ${clusterChild.pid}\nwhile kill -0 ${clusterChild.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
				{ mode: 0o755 },
			);
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.10",
				pids: [unrelatedChild.pid],
				signatures: {
					[unrelatedChild.pid]: `previous-${currentSignature}`,
				},
			});

			assert.strictEqual(
				plugin.isVersionInstanceRunning(tempDir, "8.10"),
				false,
				"a reused PID must not make its stale version appear live",
			);

			const stopped = await plugin.stopC8Run(
				{
					cacheDir: tempDir,
					version: "8.10",
				},
				false,
				{ timeoutMs: 300 },
			);

			assert.ok(
				await pollUntil(
					async () => !plugin.isPidAlive(clusterChild.pid),
					5000,
					50,
				),
				"the cluster process should be stopped",
			);
			assert.strictEqual(stopped, "8.10.5");
			assert.strictEqual(
				existsSync(staleStopMarker),
				false,
				"a version with only a reused PID must not be stopped",
			);
			assert.strictEqual(
				existsSync(stalePidfile),
				false,
				"the proven-stale pidfile should be retired",
			);
			assert.strictEqual(
				plugin.isPidAlive(unrelatedChild.pid),
				true,
				"the unrelated process that reused the PID must not be killed",
			);
			assert.strictEqual(
				plugin.hasRunningClusterPidfiles(tempDir),
				false,
				"a stale pidfile must not keep the stopped cluster marked as running",
			);
			assert.strictEqual(
				await plugin.waitForClusterExit(tempDir, {
					timeoutMs: 50,
					intervalMs: 10,
				}),
				true,
				"purge readiness must ignore the proven-stale PID",
			);
		} finally {
			restoreProcessExecutablePaths?.();
			for (const child of [unrelatedChild, clusterChild]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});
});

// ---------------------------------------------------------------------------
// stopC8Run outcomes: exact messages, their order, signals and the record
// ---------------------------------------------------------------------------

describe("Cluster Plugin – stopC8Run outcomes", () => {
	const POSIX_WITH_SIGNATURES = {
		skip:
			process.platform === "win32" ||
			!plugin.platformSupportsProcessSignature(),
	};
	const version = "8.10.1";
	const STOPPING = "Stopping Camunda 8 local cluster...";
	const STOPPED = "Cluster stopped.";
	const NOT_ACTIVE =
		"Cluster marker file is missing, but running cluster processes were detected. Proceeding with stop.";
	let tempDir: string;
	let installDir: string;
	let pidfile: string;
	let lines: string[];
	let children: ChildProcess[];
	let restoreConsole: () => void;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-stop-outcome-"));
		installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		pidfile = join(installDir, "camunda.process");
		lines = [];
		children = [];
		const { log, warn, error } = console;
		const capture = (...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		};
		console.log = capture;
		console.warn = capture;
		console.error = capture;
		restoreConsole = () => {
			console.log = log;
			console.warn = warn;
			console.error = error;
		};
	});

	afterEach(() => {
		restoreConsole();
		for (const child of children) {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
		rmSync(tempDir, { recursive: true, force: true });
	});

	async function startChild(script = READY_THEN_IDLE) {
		const child = spawn(process.execPath, ["-e", script], {
			stdio: STARTED_STDIO,
		});
		children.push(child);
		await waitForChildStart(child);
		assert.ok(child.pid, "child must have a PID");
		return { child, pid: child.pid };
	}

	async function recordChildren(
		pids: number[],
		{ active = true, recordVersion = version } = {},
	) {
		const signatures: Record<number, string> = {};
		for (const pid of pids) {
			Object.assign(
				signatures,
				(await liveSelfRecord({ version: recordVersion, pid })).signatures,
			);
		}
		plugin.writeRunningClusterRecord(tempDir, {
			version: recordVersion,
			pids,
			signatures,
			active,
		});
	}

	function installLauncher(script: string) {
		mkdirSync(installDir, { recursive: true });
		writeFileSync(join(installDir, C8RUN_BINARY), `#!/bin/sh\n${script}\n`, {
			mode: 0o755,
		});
	}

	const killAndWait = (pid: number) =>
		`kill -TERM ${pid}\nwhile kill -0 ${pid} 2>/dev/null; do sleep 0.05; done\nrm -f "${pidfile}"`;

	const exited = (child: ChildProcess) =>
		pollUntil(
			async () => child.exitCode !== null || child.signalCode !== null,
			10_000,
			50,
		);

	test("warns and clears the record when nothing runs", async () => {
		plugin.writeRunningClusterRecord(tempDir, { version, port: 9091 });

		const result = await plugin.stopC8Run({ cacheDir: tempDir, version });

		assert.strictEqual(result, undefined);
		assert.deepStrictEqual(lines, ["No cluster is currently running."]);
		assert.strictEqual(existsSync(join(tempDir, "cluster.pids")), false);
	});

	test("clears a stale active record and returns its version", async () => {
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			port: 9091,
			pids: [987_654_321],
			active: true,
		});

		const result = await plugin.stopC8Run({ cacheDir: tempDir, version });

		assert.strictEqual(result, "8.9");
		assert.deepStrictEqual(lines, [
			"Cluster marker file found, but no running cluster processes detected. Cleaning up stale marker.",
		]);
		assert.strictEqual(existsSync(join(tempDir, "cluster.pids")), false);
	});

	for (const active of [true, false]) {
		test(
			`stops a tracked cluster through c8run stop (${active ? "active" : "not active"} record)`,
			POSIX_WITH_SIGNATURES,
			async () => {
				const { child, pid } = await startChild();
				installLauncher(killAndWait(pid));
				writeFileSync(pidfile, String(pid));
				await recordChildren([pid], { active });

				const result = await plugin.stopC8Run({ cacheDir: tempDir, version });

				assert.strictEqual(result, version);
				assert.deepStrictEqual(lines, [
					...(active ? [] : [NOT_ACTIVE]),
					STOPPING,
					STOPPED,
				]);
				assert.ok(await exited(child));
				assert.strictEqual(child.signalCode, "SIGTERM");
				assert.strictEqual(existsSync(join(tempDir, "cluster.pids")), false);
			},
		);
	}

	test(
		"terminates a tracked process that c8run stop left running",
		POSIX_WITH_SIGNATURES,
		async () => {
			const { child, pid } = await startChild();
			const invoked = join(tempDir, "stop-invoked");
			installLauncher(`touch "${invoked}"\nexit 0`);
			writeFileSync(pidfile, String(pid));
			await recordChildren([pid]);

			const result = await plugin.stopC8Run(
				{ cacheDir: tempDir, version },
				false,
				{
					timeoutMs: 200,
				},
			);

			assert.strictEqual(existsSync(invoked), true);
			assert.strictEqual(result, version);
			assert.deepStrictEqual(lines, [
				STOPPING,
				"Terminated 1 orphaned cluster process that c8run no longer tracked.",
				STOPPED,
			]);
			assert.ok(await exited(child));
			assert.strictEqual(child.signalCode, "SIGTERM");
			assert.strictEqual(existsSync(join(tempDir, "cluster.pids")), false);
		},
	);

	test(
		"escalates to SIGKILL for tracked orphans only",
		POSIX_WITH_SIGNATURES,
		async () => {
			const polite = await startChild();
			// The handler is installed before the ready line, so SIGTERM is
			// ignored, but recorded: SIGKILL must come after a SIGTERM.
			const termReceived = join(tempDir, "stubborn-sigterm");
			const stubborn = await startChild(
				`process.on("SIGTERM", () => require("node:fs").writeFileSync(${JSON.stringify(termReceived)}, "")); ${READY_THEN_IDLE}`,
			);
			const untracked = await startChild();
			await recordChildren([polite.pid, stubborn.pid], {
				recordVersion: "8.9",
			});

			const result = await plugin.stopC8Run({
				cacheDir: tempDir,
				version: "8.9",
			});

			assert.strictEqual(result, "8.9");
			assert.deepStrictEqual(lines, [
				STOPPING,
				"Terminated 2 orphaned cluster processes that c8run no longer tracked.",
				STOPPED,
			]);
			assert.ok(await exited(polite.child));
			assert.ok(await exited(stubborn.child));
			assert.strictEqual(polite.child.signalCode, "SIGTERM");
			assert.strictEqual(stubborn.child.signalCode, "SIGKILL");
			assert.strictEqual(existsSync(termReceived), true);
			assert.strictEqual(plugin.isPidAlive(untracked.pid), true);
			assert.strictEqual(existsSync(join(tempDir, "cluster.pids")), false);
		},
	);

	test("keeps the record and fails when a recorded process cannot be stopped", async () => {
		// Stop never signals its own process, so the record entry survives.
		plugin.writeRunningClusterRecord(tempDir, {
			...(await liveSelfRecord({ version: "8.9" })),
			port: 9091,
			active: true,
		});

		await assert.rejects(
			() => plugin.stopC8Run({ cacheDir: tempDir, version: "8.9" }),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.strictEqual(
					error.message,
					`Stop incomplete: 1 recorded cluster process could not be confirmed stopped (PID: ${process.pid}). The durable PID record was kept — retry with "c8ctl cluster stop".`,
				);
				return true;
			},
		);

		assert.deepStrictEqual(lines, [
			STOPPING,
			'Some recorded cluster processes could not be confirmed stopped; keeping the durable PID record so "c8ctl cluster stop" can retry.',
		]);
		const record = plugin.readRunningClusterRecord(tempDir);
		assert.deepStrictEqual(record?.pids, [process.pid]);
		assert.strictEqual(record?.active, undefined);
		assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
	});

	for (const failure of [
		{
			name: "a nonzero exit",
			script: "echo boom >&2\nexit 3",
			message: "Stop command failed with code 3:\nboom\n",
		},
		{
			name: "a signal",
			script: "kill -KILL $$",
			message: "Stop command terminated by signal SIGKILL",
		},
	]) {
		test(
			`reports c8run stop ending with ${failure.name}`,
			POSIX_WITH_SIGNATURES,
			async () => {
				const { child, pid } = await startChild();
				installLauncher(`${killAndWait(pid)}\n${failure.script}`);
				writeFileSync(pidfile, String(pid));
				await recordChildren([pid]);

				await assert.rejects(
					() => plugin.stopC8Run({ cacheDir: tempDir, version }),
					(error: unknown) => {
						assert.ok(error instanceof Error);
						assert.strictEqual(error.message, failure.message);
						return true;
					},
				);

				assert.deepStrictEqual(lines, [STOPPING]);
				assert.ok(await exited(child));
				assert.strictEqual(existsSync(join(tempDir, "cluster.pids")), false);
			},
		);
	}

	test(
		"keeps an untracked survivor unsignalled and names the purge version",
		POSIX_WITH_SIGNATURES,
		async () => {
			const componentLauncher = join(
				installDir,
				`camunda-zeebe-${version}`,
				"bin",
				"camunda",
			);
			const child = spawnClusterLauncher(componentLauncher);
			children.push(child);
			await waitForChildStart(child);
			const pid = child.pid;
			assert.ok(pid, "child must have a PID");
			const restorePaths = mockProcessExecutablePaths(
				{ [pid]: componentLauncher },
				join(tempDir, "mock-bin"),
			);
			try {
				const invoked = join(tempDir, "stop-invoked");
				installLauncher(`touch "${invoked}"\nexit 0`);
				writeFileSync(pidfile, String(pid));

				await assert.rejects(
					() =>
						plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
							timeoutMs: 200,
							purge: true,
						}),
					(error: unknown) => {
						assert.ok(error instanceof Error);
						const purgeHint = ` Once they exit, run: c8ctl cluster purge ${version}.`;
						assert.strictEqual(
							error.message,
							`Stop incomplete: 1 c8run pidfile process could not be safely reaped because cluster ownership could not be verified (PID: ${pid}). ` +
								"The version-attributed recovery record was kept; verify and stop these processes manually." +
								` If a PID no longer belongs to Camunda, delete: ${pidfile} (PID ${pid}), ${join(tempDir, "cluster.pids")}.` +
								` Stop command reported success, but c8run ${version} processes are still running.${purgeHint}${purgeHint}`,
						);
						return true;
					},
				);

				assert.strictEqual(existsSync(invoked), true);
				assert.deepStrictEqual(lines, [
					NOT_ACTIVE,
					STOPPING,
					"Some live c8run pidfile processes have no verifiable start signature; keeping their version-attributed recovery record without signalling them.",
				]);
				assert.strictEqual(plugin.isPidAlive(pid), true);
				assert.deepStrictEqual(
					plugin
						.readRunningClusterRecord(tempDir)
						?.pidfileSurvivors.map(
							(survivor: { pid: number; signalable: boolean }) => [
								survivor.pid,
								survivor.signalable,
							],
						),
					[[pid, false]],
				);
			} finally {
				restorePaths();
			}
		},
	);
});

// ---------------------------------------------------------------------------
// hasRunningClusterPidfiles
// ---------------------------------------------------------------------------

describe("Cluster Plugin – hasRunningClusterPidfiles", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("returns false when cache dir does not exist", () => {
		const result = plugin.hasRunningClusterPidfiles(
			join(tempDir, "nonexistent"),
		);
		assert.strictEqual(result, false);
	});

	test("returns false when no version directories exist", () => {
		const result = plugin.hasRunningClusterPidfiles(tempDir);
		assert.strictEqual(result, false);
	});

	test("returns false when .process files contain invalid PIDs", () => {
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(join(versionDir, "camunda.process"), "not-a-number");
		const result = plugin.hasRunningClusterPidfiles(tempDir);
		assert.strictEqual(result, false);
	});

	test("returns false when .process files reference non-running PIDs", () => {
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		// Use a PID that almost certainly does not exist
		writeFileSync(join(versionDir, "camunda.process"), "999999999");
		const result = plugin.hasRunningClusterPidfiles(tempDir);
		assert.strictEqual(result, false);
	});

	test("returns true when a .process file references the current process PID", () => {
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		// Use our own PID — guaranteed to be running
		writeFileSync(join(versionDir, "camunda.process"), String(process.pid));
		const result = plugin.hasRunningClusterPidfiles(tempDir);
		assert.strictEqual(result, true);
	});

	test("detects live descendants after a stale PID in a multi-PID file", () => {
		const stalePid = 999_999_999;
		assert.equal(plugin.isPidAlive(stalePid), false);
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(
			join(versionDir, "camunda.process"),
			`${stalePid}\n${process.pid}\n${process.pid}`,
		);

		assert.deepStrictEqual(plugin.collectPidfilePids(tempDir), [
			stalePid,
			process.pid,
		]);
		assert.strictEqual(plugin.hasRunningClusterPidfiles(tempDir), true);
	});

	test("ignores a pidfile PID when its recorded signature proves reuse", {
		skip: !plugin.platformSupportsProcessSignature(),
	}, async () => {
		const signature = await pollUntilValue(
			async () => plugin.processStartSignature(process.pid) || undefined,
			SIGNATURE_DEADLINE_MS,
			100,
			"process start signature for reused PID fixture",
		);
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(join(versionDir, "camunda.process"), String(process.pid));

		assert.strictEqual(
			plugin.hasLivePidfileProcesses(
				tempDir,
				"8.8",
				new Map([[process.pid, `${signature}-previous`]]),
			),
			false,
		);
	});

	test("ignores non-.process files", () => {
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(join(versionDir, "camunda.log"), String(process.pid));
		const result = plugin.hasRunningClusterPidfiles(tempDir);
		assert.strictEqual(result, false);
	});

	// #560 — the durable PID record must keep a running instance visible even
	// after its install dir (and its .process pidfiles) is replaced/removed.
	test("returns true from the durable PID record when the install dir is gone", async () => {
		// No c8run-* dirs at all — only the cache-root record, referencing a
		// live PID (our own). This is the orphaned-process scenario.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());
		assert.strictEqual(plugin.hasRunningClusterPidfiles(tempDir), true);
	});

	test("returns false from the durable PID record when its PIDs are dead", () => {
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			pids: [999999999],
		});
		assert.strictEqual(plugin.hasRunningClusterPidfiles(tempDir), false);
	});
});

// ---------------------------------------------------------------------------
// #560 — durable running-cluster PID record & orphan reaping
// ---------------------------------------------------------------------------

describe("Cluster Plugin – running-cluster PID record (#560)", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("write/read/clear round-trips the record", () => {
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);

		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			pids: [111, 222, 111],
		});
		const record = plugin.readRunningClusterRecord(tempDir);
		assert.strictEqual(record.version, "8.9");
		// De-duplicated, positive integers only.
		assert.deepStrictEqual([...record.pids].sort(), [111, 222]);

		plugin.clearRunningClusterRecord(tempDir);
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
	});

	test("folds the old marker files into the record and deletes them", () => {
		const markers = ["cluster.active", "cluster.version", "cluster.port"];
		const writeMarkers = (version: string, port: string) => {
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), version);
			writeFileSync(join(tempDir, "cluster.port"), port);
		};

		// Markers next to an existing record add the active flag and the port.
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			pids: [111],
			signatures: { 111: "sig" },
		});
		writeMarkers("8.9", "9091");
		assert.deepStrictEqual(plugin.readRunningClusterRecord(tempDir), {
			version: "8.9",
			pids: [111],
			signatures: { 111: "sig" },
			pidfileSurvivors: [],
			port: 9091,
			active: true,
		});
		for (const marker of markers) {
			assert.strictEqual(existsSync(join(tempDir, marker)), false, marker);
		}

		// Markers alone become an active record that owns no process.
		plugin.clearRunningClusterRecord(tempDir);
		writeMarkers("8.10", "9092");
		assert.strictEqual(plugin.readClusterPort(tempDir), 9092);
		assert.deepStrictEqual(plugin.readRunningClusterRecord(tempDir), {
			version: "8.10",
			pids: [],
			signatures: {},
			pidfileSurvivors: [],
			port: 9092,
			active: true,
		});
		for (const marker of markers) {
			assert.strictEqual(existsSync(join(tempDir, marker)), false, marker);
		}

		// Without a record or an active marker there is nothing to fold.
		plugin.clearRunningClusterRecord(tempDir);
		writeFileSync(join(tempDir, "cluster.port"), "9093");
		assert.strictEqual(plugin.readClusterPort(tempDir), 8080);
		assert.strictEqual(existsSync(join(tempDir, "cluster.port")), false);
	});

	test("isVersionInstanceRunning is true from a live .process pidfile", () => {
		const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(join(versionDir, "camunda.process"), String(process.pid));
		assert.strictEqual(plugin.isVersionInstanceRunning(tempDir, "8.9"), true);
	});

	test("isVersionInstanceRunning is true from the record after the install dir is removed", async () => {
		// No install dir; only the durable record attributes a live PID to 8.9.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());
		assert.strictEqual(plugin.isVersionInstanceRunning(tempDir, "8.9"), true);
		// A different version is not implicated by that record.
		assert.strictEqual(plugin.isVersionInstanceRunning(tempDir, "8.8"), false);
	});

	test("purgeInstalledVersion refuses to remove a running version's install dir", () => {
		const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(join(versionDir, "camunda.process"), String(process.pid));

		assert.throws(
			() => plugin.purgeInstalledVersion({ cacheDir: tempDir, version: "8.9" }),
			/still running/i,
		);
		// The install dir must survive the refused purge.
		assert.strictEqual(existsSync(versionDir), true);
	});

	test("stopC8Run reaps an orphaned process the record still tracks after its install dir is gone", async () => {
		// A real, long-lived child stands in for the orphaned Java process.
		const child = spawnIdleNode();
		await waitForChildStart(child);

		try {
			assert.ok(child.pid, "spawned child must have a PID");
			// Markers + record survive; the install dir (and its binary) does NOT,
			// exactly as when a running version's cache dir is replaced/removed.
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.9");
			plugin.writeRunningClusterRecord(
				tempDir,
				await liveSelfRecord({ pid: child.pid }),
			);

			assert.strictEqual(plugin.isPidAlive(child.pid), true);

			const stopped = await plugin.stopC8Run({
				cacheDir: tempDir,
				version: "8.9",
			});

			// The orphan is terminated…
			await pollUntil(async () => !plugin.isPidAlive(child.pid), 5000, 50);
			assert.strictEqual(plugin.isPidAlive(child.pid), false);
			// …markers and the record are cleaned up…
			assert.strictEqual(existsSync(join(tempDir, "cluster.active")), false);
			assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
			// …and stop reports the version it stopped.
			assert.strictEqual(stopped, "8.9");
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	// #560 — a rolling `install` must refuse to replace a version's install dir
	// while an instance started from it is still running (only the durable PID
	// record, not a pidfile, may witness it). Otherwise the in-place upgrade
	// orphans the process and frees none of its ports.
	test("ensureC8RunInstalled rejects a rolling update while a live PID record exists, leaving the install intact", async () => {
		const installDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
		mkdirSync(installDir, { recursive: true });
		// A c8run binary so isC8RunInstalled() is true and findC8RunBinaryPath resolves.
		writeFileSync(join(installDir, C8RUN_BINARY), "#!/bin/sh\n");
		const config = { cacheDir: tempDir, version: "8.9", checkForUpdates: true };
		// Stored ETag differs from the (stubbed) remote ETag → an update is available.
		plugin.storeETag(config, "old-etag");
		// The durable record is the ONLY witness that the version is still running
		// (no .process pidfile), exactly the orphan-prevention path under test.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());

		const originalFetch = globalThis.fetch;
		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({
				ok: true,
				headers: { get: (h: string) => (h === "etag" ? "new-etag" : null) },
			}),
			writable: true,
			configurable: true,
		});
		try {
			await assert.rejects(
				() => plugin.ensureC8RunInstalled(config),
				/still running/i,
			);
			// The install dir must survive the refused rolling update.
			assert.strictEqual(existsSync(join(installDir, C8RUN_BINARY)), true);
		} finally {
			Object.defineProperty(globalThis, "fetch", {
				value: originalFetch,
				writable: true,
				configurable: true,
			});
		}
	});

	// #560/#568 — the download/extract fallback must also refuse to run over a
	// live instance. When the install dir exists but its binary is missing,
	// isC8RunInstalled() is false, so the rolling-update guard is skipped and
	// control falls through to download/extract, which would extract into the
	// live version dir and overwrite files under the running cluster.
	test("ensureC8RunInstalled refuses to (re)install over a running instance whose binary is missing", async () => {
		const installDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
		mkdirSync(installDir, { recursive: true });
		// Deliberately NO c8run binary → isC8RunInstalled() is false.
		// A live instance is still attributed to 8.9 via the durable record.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());
		const config = { cacheDir: tempDir, version: "8.9" };

		await assert.rejects(
			() => plugin.ensureC8RunInstalled(config),
			/still running/i,
		);
		// The refusal fires before any download/extract, so the dir is untouched.
		assert.strictEqual(existsSync(installDir), true);
	});

	// #560 — the PID-reuse guard: a recorded PID is only honoured when its
	// captured start signature still matches, so a reused numeric PID is not
	// mistaken for the original cluster process.
	test("recordedPidIsLive honours a matching signature and rejects a mismatch", () => {
		const sig = plugin.processStartSignature(process.pid);
		if (sig) {
			// Platform can fingerprint: the real signature matches (live), a
			// deliberately wrong one does not (treated as a reused PID → not live).
			assert.strictEqual(plugin.recordedPidIsLive(process.pid, sig), true);
			assert.strictEqual(
				plugin.recordedPidIsLive(process.pid, `${sig}-tampered-mismatch`),
				false,
			);
		} else {
			// Platform cannot fingerprint (e.g. unsupported OS): degrade to a
			// liveness-only check so a real orphan is never stranded.
			assert.strictEqual(
				plugin.recordedPidIsLive(process.pid, "unverifiable"),
				true,
			);
		}
		// A dead PID is never live, regardless of any recorded signature.
		assert.strictEqual(plugin.recordedPidIsLive(999999999, "whatever"), false);
	});

	// #568 — a recorded entry with NO signature is trusted (liveness only) ONLY
	// where the platform cannot fingerprint. On a fingerprinting platform our
	// writer always signs live PIDs, so a signature-less entry can only be a
	// stale/legacy/hand-edited cluster.pids and must be rejected rather than risk
	// signalling a reused, unrelated process.
	test("recordedPidIsLive rejects a signature-less live PID on fingerprinting platforms", () => {
		const canFingerprint = plugin.platformSupportsProcessSignature();
		const live = plugin.recordedPidIsLive(process.pid, undefined);
		if (canFingerprint) {
			assert.strictEqual(
				live,
				false,
				"a signature-less record entry must not be trusted where fingerprinting is available",
			);
		} else {
			assert.strictEqual(
				live,
				true,
				"where no PID can carry a signature, degrade to liveness-only so a real orphan is never stranded",
			);
		}
	});

	test("does not reap a recorded PID when its current signature cannot be read", {
		skip: process.platform === "win32",
	}, async () => {
		const child = spawnIdleNode();
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;

		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "the recorded process must have a PID");
			const pid = child.pid;
			const mockBinDir = join(tempDir, "signature-mock-bin");
			const signatureAvailable = join(tempDir, "signature-available");
			mkdirSync(mockBinDir, { recursive: true });
			writeFileSync(
				join(mockBinDir, "ps"),
				`#!/bin/sh\nif [ -f "${signatureAvailable}" ]; then\n  printf '%s\\n' 'Mon Jan 1 00:00:00 2020 /cluster'\n  exit 0\nfi\nexit 1\n`,
				{ mode: 0o755 },
			);
			writeFileSync(signatureAvailable, "");
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			process.env.PATH = originalPath
				? `${mockBinDir}${delimiter}${originalPath}`
				: mockBinDir;

			const signature = plugin.processStartSignature(pid);
			assert.ok(signature, "the initial process identity must be captured");
			const installDir = join(tempDir, "c8run-8.9", "c8run-8.9");
			const pidfile = join(installDir, "camunda.process");
			const stopMarker = join(tempDir, "stop-started");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.9",
				pids: [pid],
				signatures: { [pid]: signature },
			});
			rmSync(signatureAvailable);

			assert.strictEqual(plugin.processStartSignature(pid), null);
			assert.strictEqual(
				plugin.recordedPidIsLive(pid, signature),
				false,
				"an unavailable current signature is not positive identity proof",
			);
			assert.deepStrictEqual(
				plugin.liveRecordedPids(tempDir),
				[pid],
				"an unknown identity must remain visible for a later safe retry",
			);
			assert.strictEqual(await plugin.reapClusterProcesses(tempDir), 0);
			assert.strictEqual(plugin.isPidAlive(pid), true);
			await assert.rejects(
				() => plugin.stopC8Run({ cacheDir: tempDir, version: "8.9" }),
				/Stop incomplete/,
			);
			assert.deepStrictEqual(
				plugin.liveRecordedPids(tempDir),
				[pid],
				"stop must retain an unknown process instead of reporting success",
			);
			assert.strictEqual(existsSync(stopMarker), false);
			assert.strictEqual(existsSync(pidfile), true);

			writeFileSync(signatureAvailable, "");
			assert.strictEqual(await plugin.reapClusterProcesses(tempDir), 1);
			assert.ok(
				await pollUntil(async () => !plugin.isPidAlive(pid), 5000, 50),
				"the process may be reaped after its recorded identity is verified",
			);
		} finally {
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
			os.platform = originalPlatform;
			syncBuiltinESMExports();
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	// #568 — the same enforcement observed end-to-end: a signature-less durable
	// record must not keep a version "running" on a fingerprinting platform.
	test("isVersionInstanceRunning ignores a signature-less record on fingerprinting platforms", () => {
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			pids: [process.pid],
		});
		const expected = !plugin.platformSupportsProcessSignature();
		assert.strictEqual(
			plugin.isVersionInstanceRunning(tempDir, "8.9"),
			expected,
		);
	});

	test("liveRecordedPids drops a recorded PID whose start signature no longer matches", () => {
		const sig = plugin.processStartSignature(process.pid);
		if (!sig) {
			// Signature-based discrimination is not available on this platform;
			// the guard degrades to liveness-only, which other tests already cover.
			return;
		}
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			pids: [process.pid],
			signatures: { [process.pid]: `${sig}-reused-pid` },
		});
		// The PID is alive but its signature mismatches → it is NOT ours.
		assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
		assert.strictEqual(plugin.isVersionInstanceRunning(tempDir, "8.9"), false);
	});

	test("stopC8Run does not terminate a live PID whose recorded signature no longer matches", async () => {
		// A real, long-lived child stands in for an unrelated process that reused
		// the recorded numeric PID after the original cluster process exited.
		const child = spawnIdleNode();
		await waitForChildStart(child);

		try {
			const sig = plugin.processStartSignature(child.pid);
			if (!sig || child.pid == null) {
				// Cannot fingerprint on this platform — skip; the liveness-only
				// fallback is intentional and covered elsewhere.
				return;
			}
			const pid = child.pid;
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.9");
			// Recorded with a signature that will NOT match the live child.
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.9",
				pids: [pid],
				signatures: { [pid]: `${sig}-stale-reused` },
			});

			await plugin.stopC8Run({ cacheDir: tempDir, version: "8.9" });

			// The unrelated process must be left untouched…
			assert.strictEqual(plugin.isPidAlive(child.pid), true);
			// …and the now-unmatched record is cleared (no live recorded PIDs).
			assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	// #560 — the start call site itself must persist the durable record. Drive
	// the snapshot function used at that call site with a live child's pidfile
	// and assert the cache-root record captures the live PID and its signature,
	// so a regression that drops this snapshot cannot pass unnoticed.
	test("recordRunningClusterPids snapshots the live PID and its signature from the install dir", () => {
		const child = spawnIdleNode();
		return waitForChildStart(child)
			.then(() => {
				if (child.pid == null) {
					throw new Error("spawned child has no PID");
				}
				const pid = child.pid;
				const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
				mkdirSync(versionDir, { recursive: true });
				writeFileSync(join(versionDir, "camunda.process"), String(pid));

				plugin.recordRunningClusterPids({ cacheDir: tempDir, version: "8.9" });

				const record = plugin.readRunningClusterRecord(tempDir);
				assert.strictEqual(record.version, "8.9");
				assert.ok(
					record.pids.includes(pid),
					"the record must contain the live PID from the install dir",
				);
				const sig = plugin.processStartSignature(pid);
				if (sig) {
					assert.strictEqual(
						record.signatures?.[pid],
						sig,
						"the record must capture the live PID's start signature",
					);
				}
			})
			.finally(() => {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			});
	});

	// #560 — a record with no version attribution must never expose its PIDs;
	// otherwise a malformed cluster.pids could aim `cluster stop` at an
	// unrelated live process.
	test("readRunningClusterRecord rejects a record with no version even when it has PIDs", () => {
		writeFileSync(
			join(tempDir, "cluster.pids"),
			JSON.stringify({ version: null, pids: [process.pid] }),
		);
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
	});

	// #560 — cleanup / no-running paths must retire a stale record (no live
	// PIDs) but keep one that still tracks a live process.
	test("clearStaleRunningClusterRecord drops a dead-PID record but keeps a live one", async () => {
		// Dead PID → the record is stale and must be retired.
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			pids: [999999999],
		});
		plugin.clearStaleRunningClusterRecord(tempDir);
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);

		// Live PID → the record must survive.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());
		plugin.clearStaleRunningClusterRecord(tempDir);
		assert.notStrictEqual(plugin.readRunningClusterRecord(tempDir), null);
	});

	// #560 — a record whose version fails the path-traversal guard must be
	// treated as unusable, so `cluster stop` never interpolates a traversal
	// version into a binary path.
	test("readRunningClusterRecord rejects a record whose version fails validateVersionSpec", () => {
		writeFileSync(
			join(tempDir, "cluster.pids"),
			JSON.stringify({ version: "foo/../../tmp", pids: [process.pid] }),
		);
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);

		// A well-formed version is still accepted.
		writeFileSync(
			join(tempDir, "cluster.pids"),
			JSON.stringify({ version: "8.9.5", pids: [process.pid] }),
		);
		assert.strictEqual(
			plugin.readRunningClusterRecord(tempDir)?.version,
			"8.9.5",
		);
	});

	// #560 — termination is gated on the recorded start signature, not bare
	// numeric liveness: a live PID whose signature no longer matches (PID reuse)
	// must NOT be signalled, and reaping must report it as not-terminated.
	test("reapClusterProcesses never signals a live PID whose recorded signature no longer matches", async () => {
		const child = spawnIdleNode();
		try {
			await waitForChildStart(child);
			if (child.pid == null) {
				throw new Error("spawned child has no PID");
			}
			const pid = child.pid;
			// Record the live PID but with a signature that cannot match it,
			// standing in for a PID that was reused by an unrelated process.
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.9",
				pids: [pid],
				signatures: { [pid]: "linux:0-stale-reused" },
			});

			const reaped = await plugin.reapClusterProcesses(tempDir);

			assert.strictEqual(
				reaped,
				0,
				"a signature-mismatched PID must not be reaped",
			);
			assert.strictEqual(
				plugin.isPidAlive(pid),
				true,
				"the unrelated live process must be left untouched",
			);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	// #560 — on a platform that can fingerprint processes, a recorded PID must
	// never be persisted without a signature: otherwise a number reused after
	// the process exits would fall back to numeric-only liveness and the reap
	// path could signal an unrelated process.
	test("recordRunningClusterPids records no PID without a signature on a fingerprinting platform", async () => {
		const child = spawnIdleNode();
		try {
			await waitForChildStart(child);
			if (child.pid == null) {
				throw new Error("spawned child has no PID");
			}
			const pid = child.pid;
			const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
			mkdirSync(versionDir, { recursive: true });
			writeFileSync(join(versionDir, "camunda.process"), String(pid));

			plugin.recordRunningClusterPids({ cacheDir: tempDir, version: "8.9" });

			const record = plugin.readRunningClusterRecord(tempDir);
			if (plugin.platformSupportsProcessSignature()) {
				for (const recordedPid of record.pids) {
					assert.ok(
						record.signatures?.[recordedPid],
						`recorded PID ${recordedPid} must carry a signature on a fingerprinting platform`,
					);
				}
			}
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	// #560 — the fingerprinting-capability check must be true on every
	// CI-supported platform (Linux, macOS, Windows), so the record-building path
	// omits un-fingerprintable PIDs rather than degrading to liveness-only.
	test("platformSupportsProcessSignature is true on supported platforms", () => {
		assert.strictEqual(plugin.platformSupportsProcessSignature(), true);
	});

	// #560 — deterministic coverage for the null-signature branch: a PID that is
	// live at record time but whose fingerprint cannot be captured (the process
	// exited in the capture window, or `ps` failed) must be OMITTED on a
	// fingerprinting platform, never persisted without a signature. The signature
	// source is injected so the branch is exercised without racing a real exit.
	test("recordRunningClusterPids omits a live PID whose signature cannot be captured", async () => {
		if (!plugin.platformSupportsProcessSignature()) {
			return; // liveness-only fallback platform: no signature branch to exercise
		}
		const child = spawnIdleNode();
		try {
			await waitForChildStart(child);
			if (child.pid == null) {
				throw new Error("spawned child has no PID");
			}
			const pid = child.pid;
			const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
			mkdirSync(versionDir, { recursive: true });
			writeFileSync(join(versionDir, "camunda.process"), String(pid));

			// Signature capture forced to fail for a genuinely live PID.
			plugin.recordRunningClusterPids(
				{ cacheDir: tempDir, version: "8.9" },
				{ signatureOf: () => null },
			);
			const omitted = plugin.readRunningClusterRecord(tempDir);
			assert.ok(
				!(omitted?.pids ?? []).includes(pid),
				"a live PID with no capturable signature must be omitted",
			);

			// With a signature the same live PID is recorded and carries it.
			plugin.recordRunningClusterPids(
				{ cacheDir: tempDir, version: "8.9" },
				{ signatureOf: () => "stub-signature" },
			);
			const kept = plugin.readRunningClusterRecord(tempDir);
			assert.ok(
				kept.pids.includes(pid),
				"a fingerprintable live PID must be recorded",
			);
			assert.strictEqual(kept.signatures?.[pid], "stub-signature");
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	// A fingerprint query that fails or times out once on a LIVE process (a slow
	// PowerShell/CIM call on a loaded Windows runner) must not leave the process
	// out of the stop record: stop only reaps recorded PIDs, so a dropped PID is
	// orphaned. The signature source is injected so the transient failure is
	// deterministic.
	test("recordRunningClusterPids retries a transient signature failure so stop still reaps the process", async () => {
		if (!plugin.platformSupportsProcessSignature()) {
			return; // liveness-only fallback platform: no signature branch to exercise
		}
		const child = spawnIdleNode();
		try {
			await waitForChildStart(child);
			if (child.pid == null) {
				throw new Error("spawned child has no PID");
			}
			const pid = child.pid;
			const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
			mkdirSync(versionDir, { recursive: true });
			writeFileSync(join(versionDir, "camunda.process"), String(pid));

			let calls = 0;
			plugin.recordRunningClusterPids(
				{ cacheDir: tempDir, version: "8.9" },
				{
					signatureOf: (candidate: number) => {
						calls += 1;
						return calls === 1 ? null : plugin.processStartSignature(candidate);
					},
					signatureRetryDelayMs: 1,
				},
			);

			assert.strictEqual(calls, 2, "the failed query must be retried once");
			const record = plugin.readRunningClusterRecord(tempDir);
			assert.ok(
				record.pids.includes(pid),
				"a live PID whose first signature query failed must still be recorded",
			);
			assert.ok(
				record.signatures?.[pid],
				"the recorded PID must carry a signature",
			);

			assert.strictEqual(await plugin.reapClusterProcesses(tempDir), 1);
			assert.ok(
				await pollUntil(async () => !plugin.isPidAlive(pid), 10_000, 50),
				"the recorded process must be terminated by the stop backstop",
			);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	// The retry is only for a process that is still alive: a PID that is gone is
	// a final answer, and a signature that never materialises is still never
	// persisted as a bare PID (that would re-open the PID-reuse hazard).
	test("recordRunningClusterPids does not retry a dead PID and never records an unsigned one", () => {
		if (!plugin.platformSupportsProcessSignature()) {
			return;
		}
		const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
		mkdirSync(versionDir, { recursive: true });
		const deadPid = 2 ** 22 + 12345;
		assert.strictEqual(plugin.isPidAlive(deadPid), false);
		writeFileSync(join(versionDir, "camunda.process"), String(deadPid));

		let calls = 0;
		plugin.recordRunningClusterPids(
			{ cacheDir: tempDir, version: "8.9" },
			{
				signatureOf: () => {
					calls += 1;
					return null;
				},
				signatureRetryDelayMs: 1,
				skipEmpty: true,
			},
		);

		assert.strictEqual(calls, 1, "a dead PID must not be retried");
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
	});
});
