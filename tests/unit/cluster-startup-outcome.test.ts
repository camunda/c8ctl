import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { c8SignalledWhen, c8WithEnv, parseJson } from "../utils/cli.ts";
import {
	NEEDS_REAL_SIGNATURES,
	useDeterministicPsWhenSandboxed,
} from "../utils/cluster-plugin.ts";
import { asRecord } from "../utils/guards.ts";
import { pollUntil } from "../utils/polling.ts";

// Fixtures here must be stopped successfully; inside a macOS sandbox real
// `ps` cannot run, so give them deterministic signatures (#1393).
useDeterministicPsWhenSandboxed();

describe("cluster startup outcomes through the CLI", () => {
	let cacheDir: string;
	let installDir: string;
	let preload: string;
	let children: ChildProcess[];

	beforeEach(() => {
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-startup-outcome-"));
		installDir = join(cacheDir, "c8run-8.10.1");
		mkdirSync(installDir);
		children = [];
		writeFileSync(join(cacheDir, "fixture-executable-paths.txt"), "");
		preload = join(cacheDir, "health.mjs");
		writeFileSync(
			preload,
			`import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
const spawn = childProcess.spawn;
const originalExecFileSync = childProcess.execFileSync;
const originalReadlinkSync = fs.readlinkSync;
const executablePathsFile = join(process.env.C8RUN_CACHE_DIR, 'fixture-executable-paths.txt');
const fixtureExecutablePath = (pid) => fs.readFileSync(executablePathsFile, 'utf8')
  .split(/\\r?\\n/)
  .reverse()
  .find((line) => line.startsWith(pid + '\\t'))
  ?.slice(String(pid).length + 1) ?? null;
// Report launch metadata only for process IDs registered by this fixture.
fs.readlinkSync = (path, ...args) => {
  const pid = /^\\/proc\\/(\\d+)\\/exe$/.exec(String(path))?.[1];
  return (pid && fixtureExecutablePath(pid)) || originalReadlinkSync(path, ...args);
};
childProcess.execFileSync = (command, args, options) => {
  const commandArgs = Array.isArray(args) ? args : [];
  if (command === 'lsof') {
    const pidIndex = commandArgs.indexOf('-p');
    const pid = pidIndex < 0 ? undefined : commandArgs[pidIndex + 1];
    const executablePath = pid && fixtureExecutablePath(pid);
    if (executablePath) return 'n' + executablePath + '\\n';
  }
  if (command === 'powershell') {
    const commandText = commandArgs.join(' ');
    const pid = /ProcessId=(\\d+)/.exec(commandText)?.[1];
    const executablePath = pid && fixtureExecutablePath(pid);
    if (executablePath && commandText.includes('$p.ExecutablePath')) {
      return executablePath + '\\n';
    }
  }
  return originalExecFileSync(command, args, options);
};
const installDir = join(process.env.C8RUN_CACHE_DIR, 'c8run-8.10.1');
const binary = join(installDir, process.platform === 'win32' ? 'c8run.exe' : 'c8run');
// Replace only the fixture executable; PID identity and cleanup use real OS processes.
childProcess.spawn = (command, args, options) => command === binary
  ? spawn(process.execPath, [join(installDir, 'launcher.mjs'), ...args], options)
  : spawn(command, args, options);
// Fail every cluster.pids write after the first N (the pre-spawn write).
const renameSync = fs.renameSync;
let recordWrites = 0;
fs.renameSync = (from, to, ...args) => {
  const allowed = process.env.TEST_RECORD_WRITES_ALLOWED;
  if (allowed && String(to).endsWith('cluster.pids') && ++recordWrites > Number(allowed)) {
    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
  }
  return renameSync(from, to, ...args);
};
syncBuiltinESMExports();
const now = Date.now;
let elapsed = 0;
Date.now = () => now() + elapsed;
let probes = 0;
if (process.env.TEST_HEALTH === 'FLAKY') {
  // Skip the real 2s poll interval so the unsuccessful probes stay fast.
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 2000 ? 0 : ms, ...rest);
}
globalThis.fetch = async () => {
  if (process.env.TEST_HEALTH === 'FLAKY') {
    // Refused, then not ready, then healthy: debug must report each probe.
    probes += 1;
    if (probes === 1) throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
    if (probes === 2) return new Response('', { status: 503 });
    return new Response(JSON.stringify({ status: 'UP' }), { status: 200 });
  }
  // Advance past readiness's deadline after an unsuccessful probe, without a wall-clock race.
  if (process.env.TEST_HEALTH === 'TIMEOUT') elapsed += 120001;
  return new Response(JSON.stringify({ status: process.env.TEST_HEALTH }), { status: 200 });
};`,
		);
	});

	afterEach(async () => {
		for (const child of children) {
			if (child.exitCode === null && child.signalCode === null) {
				const exited = once(child, "exit");
				child.kill();
				await exited;
			}
		}
		rmSync(cacheDir, { recursive: true, force: true });
	});

	const clusterEnv = (health: string) => ({
		C8RUN_CACHE_DIR: cacheDir,
		C8CTL_OUTPUT_MODE: "text",
		NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
		TEST_HEALTH: health,
	});

	const cluster = (health: string, ...args: string[]) =>
		c8WithEnv(clusterEnv(health), "cluster", ...args);

	const readRecord = () =>
		parseJson({
			stdout: readFileSync(join(cacheDir, "cluster.pids"), "utf8"),
			stderr: "",
			status: 0,
		});

	const isActive = () =>
		existsSync(join(cacheDir, "cluster.pids")) && readRecord().active === true;

	const writeRecord = (record: Record<string, unknown>) =>
		writeFileSync(join(cacheDir, "cluster.pids"), JSON.stringify(record));

	const recordFixtureExecutablePath = (pid: number, executablePath: string) => {
		appendFileSync(
			join(cacheDir, "fixture-executable-paths.txt"),
			`${pid}\t${executablePath}\n`,
		);
	};

	const componentLaunchMetadata = (name: string) => {
		const component = name === "camunda" ? "camunda-zeebe" : "connectors";
		const executable = name === "camunda" ? "camunda" : "connectors";
		return join(installDir, `${component}-8.10.1`, "bin", executable);
	};

	async function launcher(exitCode: number) {
		for (const name of ["camunda", "connectors", "connectors-sales"]) {
			const launchMetadata = componentLaunchMetadata(name);
			const child = spawn(
				process.execPath,
				["-e", "setInterval(() => {}, 1000)"],
				{ argv0: launchMetadata, stdio: "ignore" },
			);
			children.push(child);
			await once(child, "spawn");
			assert.ok(child.pid);
			recordFixtureExecutablePath(child.pid, launchMetadata);
			writeFileSync(join(cacheDir, `${name}.pid`), String(child.pid));
		}
		const binary = join(
			installDir,
			process.platform === "win32" ? "c8run.exe" : "c8run",
		);
		writeFileSync(binary, "fixture executable redirected by preload");
		writeFileSync(
			join(installDir, "launcher.mjs"),
			`import { copyFileSync, appendFileSync, readFileSync, rmSync } from 'node:fs';
appendFileSync('invocations.log', process.argv[2] + '\\n');
if (process.argv[2] === 'start') {
  for (const name of ['camunda', 'connectors', 'connectors-sales']) {
    copyFileSync('../' + name + '.pid', name + '.process');
  }
  if (${exitCode} !== 0) console.error('sales NOT READY');
  if (process.env.TEST_SUMMARY) console.log('Camunda started\\n- Operate: http://localhost:8080/operate');
  process.exitCode = ${exitCode};
}
if (process.argv[2] === 'stop') {
  // Mimic c8run stop: signal the processes its .process pidfiles track, then
  // remove those pidfiles. A process NOT tracked by a pidfile (the survivor the
  // test adds directly to the durable record) is left running.
  for (const name of ['camunda', 'connectors', 'connectors-sales']) {
    try { process.kill(Number(readFileSync(name + '.process', 'utf8').trim())); } catch {}
    try { rmSync(name + '.process'); } catch {}
  }
}
`,
		);
	}

	// A launcher whose `start` writes its .process pidfiles (so the cluster is
	// live and tracked) but then never exits — simulating c8run still starting
	// the Java services when c8ctl is interrupted. The CLI's spawn-helper
	// timeout SIGTERMs it mid-start, before any success/failure port write.
	//
	// The launcher and its service children are real processes the test must
	// reap: it records every spawned PID in `fixture.pids` (the launcher's own
	// PID included) so the test can signal the whole fixture in guaranteed
	// teardown — the launcher is unref'd and the services are doubly-orphaned,
	// so none is reachable through `children`.
	async function hangingLauncher() {
		const binary = join(
			installDir,
			process.platform === "win32" ? "c8run.exe" : "c8run",
		);
		writeFileSync(binary, "fixture executable redirected by preload");
		writeFileSync(
			join(installDir, "launcher.mjs"),
			`import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv[2] === 'start') {
  // Record our own PID first so the test can signal the launcher itself.
  appendFileSync('fixture.pids', process.pid + '\\n');
  // Launch + pidfile the cluster processes, then hang (never exit) so the
  // parent c8ctl is interrupted while we are still "starting". Record each
  // service PID for teardown; the .process pidfiles are the readiness signal.
  for (const name of ['camunda', 'connectors', 'connectors-sales']) {
    const component = name === 'camunda' ? 'camunda-zeebe' : 'connectors';
    const executable = name === 'camunda' ? 'camunda' : 'connectors';
    const launchMetadata = join(process.cwd(), component + '-8.10.1', 'bin', executable);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      argv0: launchMetadata,
      stdio: 'ignore',
    });
    child.on('spawn', () => {
      appendFileSync(
        join(process.env.C8RUN_CACHE_DIR, 'fixture-executable-paths.txt'),
        child.pid + '\\t' + launchMetadata + '\\n',
      );
      writeFileSync(name + '.process', String(child.pid));
      appendFileSync('fixture.pids', child.pid + '\\n');
    });
    child.unref();
  }
  setInterval(() => {}, 1000);
}
`,
		);
	}

	for (const debug of [false, true]) {
		test(`successful startup ${debug ? "with" : "without"} --debug prints the summary once and diagnostics only on stderr`, async () => {
			await launcher(0);
			const result = await c8WithEnv(
				{ ...clusterEnv("FLAKY"), TEST_SUMMARY: "1" },
				"cluster",
				"start",
				"8.10.1",
				...(debug ? ["--debug"] : []),
			);
			assert.equal(result.status, 0, result.stderr);
			const summaries =
				result.stdout.match(/- Operate: http:\/\/localhost:8080\/operate/g) ??
				[];
			assert.equal(summaries.length, 1, result.stdout);
			assert.doesNotMatch(result.stdout, /\[debug\]/);
			if (debug) {
				assert.match(result.stderr, /\[debug\] Spawning: .*c8run.* start/);
				assert.match(
					result.stderr,
					/\[debug\] Health check #1 \(\d+ms\): .*ECONNREFUSED/,
				);
				assert.match(
					result.stderr,
					/\[debug\] Health check #2 \(\d+ms\): HTTP 503\n/,
				);
				assert.match(
					result.stderr,
					/\[debug\] Health check #3 \(\d+ms\): HTTP 200, status UP/,
				);
			} else {
				assert.doesNotMatch(result.stderr, /\[debug\]/);
			}
		});
	}

	test("failed launcher with --debug still reports the output-size diagnostic", async () => {
		await launcher(7);
		const result = await cluster(
			"DOWN",
			"start",
			"8.10.1",
			"--physical-tenants=sales",
			"--debug",
		);
		assert.equal(result.status, 7, result.stderr);
		assert.match(
			result.stderr,
			/\[debug\] c8run exited with code 7 after writing \d+ bytes of output/,
		);
		assert.doesNotMatch(result.stdout, /\[debug\]/);
		await cluster("DOWN", "stop");
	});

	for (const { health, exitCode, expectedCode, error } of [
		{ health: "UP", exitCode: 7, expectedCode: 7, error: /sales NOT READY/ },
		{ health: "DOWN", exitCode: 7, expectedCode: 7, error: /sales NOT READY/ },
		{
			health: "TIMEOUT",
			exitCode: 0,
			expectedCode: 1,
			error: /Cluster failed to start within timeout/,
		},
	]) {
		test(`failed startup remains degraded with shared health ${health}, then stops all survivors`, async () => {
			await launcher(exitCode);
			const start = await cluster(
				health,
				"start",
				"8.10.1",
				"--physical-tenants=sales",
			);
			assert.equal(start.status, expectedCode);
			assert.match(start.stderr, error);
			assert.equal(isActive(), false);
			const text = await cluster(health, "status");
			assert.equal(text.status, 0);
			assert.match(text.stdout, /Cluster status: running after failed startup/);
			assert.match(text.stdout, /startup error|c8run logs/);
			assert.match(text.stdout, /c8ctl cluster stop.*before retrying/);
			assert.doesNotMatch(text.stdout, /replaced|removed|untracked/);
			const json = parseJson(await cluster(health, "status", "--json"));
			assert.equal(json.status, "running after failed startup");
			assert.equal(json.version, "8.10.1");
			assert.match(
				String(json.recovery),
				/c8ctl cluster stop.*before retrying/,
			);
			assert.doesNotMatch(String(json.recovery), /replaced|removed/);

			const stop = await cluster(health, "stop");
			assert.equal(stop.status, 0, stop.stderr);
			// Process exit is the correctness signal; the deadline only bounds cleanup.
			assert.ok(
				await pollUntil(
					async () =>
						children.every(
							(child) => child.exitCode !== null || child.signalCode !== null,
						),
					10_000,
					50,
				),
			);
			assert.equal(existsSync(join(cacheDir, "cluster.pids")), false);
			assert.equal(
				parseJson(await cluster("DOWN", "status", "--json")).status,
				"stopped",
			);
		});
	}

	for (const outcome of ["failed", "unknown", "pidfiles only"]) {
		test(`retry with live survivors and ${outcome} outcome fails without launching or replacing records`, {
			skip: outcome === "pidfiles only" && NEEDS_REAL_SIGNATURES,
		}, async () => {
			await launcher(7);
			assert.equal((await cluster("UP", "start", "8.10.1")).status, 7);
			const file = join(cacheDir, "cluster.pids");
			if (outcome === "unknown") {
				const record = parseJson({
					stdout: readFileSync(file, "utf8"),
					stderr: "",
					status: 0,
				});
				delete record.startupFailed;
				writeFileSync(file, JSON.stringify(record));
			} else if (outcome === "pidfiles only") {
				rmSync(file);
			}
			const recordBefore = existsSync(file) ? readFileSync(file, "utf8") : null;
			const retry = await cluster("UP", "start", "8.10.1");
			assert.equal(retry.status, 1, retry.stdout + retry.stderr);
			assert.match(retry.stdout + retry.stderr, /c8ctl cluster stop/);
			assert.equal(
				readFileSync(join(installDir, "invocations.log"), "utf8"),
				"start\n",
			);
			assert.equal(
				existsSync(file) ? readFileSync(file, "utf8") : null,
				recordBefore,
			);
			assert.equal(isActive(), false);
			assert.equal((await cluster("DOWN", "stop")).status, 0);
		});
	}

	test("successful recovery replaces stale failure metadata after survivors exit", async () => {
		await launcher(7);
		assert.equal((await cluster("UP", "start", "8.10.1")).status, 7);
		assert.equal(
			parseJson(await cluster("UP", "status", "--json")).status,
			"running after failed startup",
		);
		for (const child of children) {
			const exited = once(child, "exit");
			child.kill();
			await exited;
		}
		await launcher(0);
		const start = await cluster("UP", "start", "8.10.1");
		assert.equal(start.status, 0, start.stderr);
		const json = parseJson(await cluster("UP", "status", "--json"));
		assert.equal(json.status, "running");
		assert.equal(json.recovery, undefined);
		assert.doesNotMatch(
			readFileSync(join(cacheDir, "cluster.pids"), "utf8"),
			/"startupFailed":true/,
		);
		const stop = await cluster("DOWN", "stop");
		assert.equal(stop.status, 0, stop.stderr);
	});

	test("a healthy start whose record cannot be written still succeeds and stays stoppable", {
		skip: NEEDS_REAL_SIGNATURES,
	}, async () => {
		await launcher(0);
		const start = await c8WithEnv(
			{ ...clusterEnv("UP"), TEST_RECORD_WRITES_ALLOWED: "1" },
			"cluster",
			"start",
			"8.10.1",
		);
		assert.equal(start.status, 0, start.stderr);
		assert.match(
			`${start.stdout}${start.stderr}`,
			/Could not persist the durable cluster PID record/,
		);
		const stop = await cluster("DOWN", "stop");
		assert.equal(stop.status, 0, stop.stderr);
	});

	test("unknown startup outcome uses neutral recovery wording", async () => {
		await launcher(7);
		assert.equal((await cluster("UP", "start", "8.10.1")).status, 7);
		// Simulate a legacy record without startup-outcome metadata.
		const file = join(cacheDir, "cluster.pids");
		const record = parseJson({
			stdout: readFileSync(file, "utf8"),
			stderr: "",
			status: 0,
		});
		delete record.startupFailed;
		writeFileSync(file, JSON.stringify(record));
		for (const args of [["status"], ["status", "--json"]]) {
			const result = await cluster("UP", ...args);
			assert.match(result.stdout, /running \(untracked\)/);
			assert.match(result.stdout, /c8ctl cluster stop/);
			assert.doesNotMatch(result.stdout, /replaced|removed|failed startup/);
		}
	});

	test("a failed custom-port start persists the port so status serves its URLs", async () => {
		await launcher(7);
		const start = await cluster("UP", "start", "8.10.1", "--port=9091");
		assert.equal(start.status, 7);
		// The port is recorded even though the start failed and no active
		// marker was written — the survivors serve on it.
		assert.equal(readRecord().port, 9091);
		assert.equal(isActive(), false);
		const status = await cluster("UP", "status");
		assert.match(status.stdout, /running after failed startup/);
		assert.match(status.stdout, /Operate:\s+http:\/\/localhost:9091\/operate/);
		assert.match(status.stdout, /Zeebe REST:\s+http:\/\/localhost:9091\/v2\//);
		assert.doesNotMatch(status.stdout, /localhost:8080/);
		const json = parseJson(await cluster("UP", "status", "--json"));
		assert.equal(
			asRecord(json.urls, "status urls").operate,
			"http://localhost:9091/operate",
		);
		// Stop clears the recorded port along with the survivors.
		assert.equal((await cluster("DOWN", "stop")).status, 0);
		assert.equal(existsSync(join(cacheDir, "cluster.pids")), false);
	});

	test("status recovers the recorded port when the active marker is missing", async () => {
		await launcher(0);
		assert.equal(
			(await cluster("UP", "start", "8.10.1", "--port=9091")).status,
			0,
		);
		// Losing the active flag must not make status advertise the default
		// port while the cluster is tracked.
		const { active: _active, ...inactive } = readRecord();
		writeRecord(inactive);
		const status = await cluster("UP", "status");
		assert.match(status.stdout, /running \(untracked\)/);
		assert.match(status.stdout, /Operate:\s+http:\/\/localhost:9091\/operate/);
		assert.doesNotMatch(status.stdout, /localhost:8080/);
		const json = parseJson(await cluster("UP", "status", "--json"));
		assert.equal(
			asRecord(json.urls, "status urls").operate,
			"http://localhost:9091/operate",
		);
		assert.equal((await cluster("DOWN", "stop")).status, 0);
	});

	test("a cluster started with separate marker files is still running, found and stopped", async () => {
		await launcher(0);
		assert.equal(
			(await cluster("UP", "start", "8.10.1", "--port=9091")).status,
			0,
		);
		// Rewrite the state the way older releases left it: the process record
		// plus the cluster.active, cluster.version and cluster.port files.
		const file = join(cacheDir, "cluster.pids");
		const record = parseJson({
			stdout: readFileSync(file, "utf8"),
			stderr: "",
			status: 0,
		});
		delete record.active;
		delete record.port;
		writeFileSync(file, JSON.stringify(record));
		writeFileSync(join(cacheDir, "cluster.active"), "running");
		writeFileSync(join(cacheDir, "cluster.version"), "8.10.1");
		writeFileSync(join(cacheDir, "cluster.port"), "9091");

		const status = await cluster("UP", "status");
		assert.equal(status.status, 0, status.stderr);
		assert.match(status.stdout, /Cluster status: running$/m);
		assert.match(status.stdout, /Version:\s+8\.10\.1/);
		assert.match(status.stdout, /Operate:\s+http:\/\/localhost:9091\/operate/);
		assert.doesNotMatch(status.stdout, /untracked|localhost:8080/);

		const retry = await cluster("UP", "start", "8.10.1");
		assert.equal(retry.status, 0, retry.stderr);
		assert.match(
			retry.stdout + retry.stderr,
			/A cluster appears to be running already/,
		);
		assert.equal(
			readFileSync(join(installDir, "invocations.log"), "utf8"),
			"start\n",
		);

		const stop = await cluster("DOWN", "stop");
		assert.equal(stop.status, 0, stop.stderr);
		assert.doesNotMatch(stop.stdout + stop.stderr, /marker/);
		// Process exit is the correctness signal; the deadline only bounds cleanup.
		assert.ok(
			await pollUntil(
				async () =>
					children.every(
						(child) => child.exitCode !== null || child.signalCode !== null,
					),
				10_000,
				50,
			),
		);
		for (const name of [
			"cluster.pids",
			"cluster.active",
			"cluster.version",
			"cluster.port",
		]) {
			assert.equal(existsSync(join(cacheDir, name)), false, name);
		}
		assert.equal(
			parseJson(await cluster("DOWN", "status", "--json")).status,
			"stopped",
		);
	});

	test("status uses the recorded port when process tracking is lost", async () => {
		await launcher(0);
		assert.equal(
			(await cluster("UP", "start", "8.10.1", "--port=9091")).status,
			0,
		);
		writeRecord({ version: "8.10.1", port: 9091 });
		for (const name of ["camunda", "connectors", "connectors-sales"]) {
			rmSync(join(installDir, `${name}.process`));
		}

		const status = await cluster("UP", "status");
		assert.match(status.stdout, /Operate:\s+http:\/\/localhost:9091\/operate/);
		assert.doesNotMatch(status.stdout, /localhost:8080/);
		const json = parseJson(await cluster("UP", "status", "--json"));
		assert.equal(
			asRecord(json.urls, "status urls").operate,
			"http://localhost:9091/operate",
		);
	});

	test("a failed stop keeps the recorded port while pidfile-only survivors remain", {
		skip: NEEDS_REAL_SIGNATURES,
	}, async () => {
		await launcher(0);
		const start = await cluster("UP", "start", "8.10.1", "--port=9091");
		assert.equal(start.status, 0, `${start.stderr}\n${start.stdout}`);
		// A process c8run tracks ONLY through a .process pidfile — the durable
		// PID record never captured it. Its liveness is real (a live child), so
		// hasRunningClusterPidfiles sees it even after the recorded PIDs exit.
		const survivorLaunchMetadata = componentLaunchMetadata("camunda");
		const survivor = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1000)"],
			{ argv0: survivorLaunchMetadata, stdio: "ignore" },
		);
		children.push(survivor);
		await once(survivor, "spawn");
		assert.ok(survivor.pid);
		const survivorPid = survivor.pid;
		recordFixtureExecutablePath(survivorPid, survivorLaunchMetadata);
		writeFileSync(
			join(installDir, "camunda-survivor.process"),
			String(survivorPid),
		);

		// c8run stop signals + reaps the three recorded processes (the launcher
		// removes their pidfiles), but the pidfile-only survivor stays alive.
		const stop = await c8WithEnv(
			{ ...clusterEnv("DOWN"), C8CTL_STOP_WAIT_TIMEOUT_MS: "300" },
			"cluster",
			"stop",
		);
		assert.equal(stop.status, 1, `${stop.stderr}\n${stop.stdout}`);
		assert.match(
			`${stop.stderr}\n${stop.stdout}`,
			/Stop command reported success, but c8run 8\.10\.1 processes are still running/,
		);
		assert.ok(
			await pollUntil(
				async () =>
					children
						.filter((c) => c !== survivor)
						.every((c) => c.exitCode !== null || c.signalCode !== null),
				10_000,
				50,
			),
		);

		// The port record must survive: the survivor still serves on 9091, so a
		// later status must not fall back to advertising the default port.
		assert.equal(readRecord().port, 9091);
		const status = await cluster("UP", "status");
		assert.match(status.stdout, /Operate:\s+http:\/\/localhost:9091\/operate/);
		assert.doesNotMatch(status.stdout, /localhost:8080/);

		// Once the last tracked process exits, stop clears the port record. Wait
		// for the survivor to actually die (kill is async) before removing its
		// pidfile, so the next stop sees no live process and no pidfile.
		const exited = once(survivor, "exit");
		survivor.kill();
		await exited;
		assert.ok(
			await pollUntil(
				async () => {
					try {
						process.kill(survivorPid, 0);
						return false;
					} catch {
						return true;
					}
				},
				10_000,
				50,
			),
		);
		rmSync(join(installDir, "camunda-survivor.process"), { force: true });
		const finalStop = await cluster("DOWN", "stop");
		assert.equal(
			finalStop.status,
			0,
			`${finalStop.stderr}\n${finalStop.stdout}`,
		);
		assert.equal(existsSync(join(cacheDir, "cluster.pids")), false);
	});

	test("an interrupted start persists the port so status serves its URLs", async () => {
		await hangingLauncher();
		const fixturePids = join(installDir, "fixture.pids");
		// Guaranteed teardown: the hanging launcher and its three service
		// processes are not in `children` (the launcher is unref'd, the services
		// doubly-orphaned), so reap them by the PIDs the launcher recorded — even
		// when an assertion fails. Runs before `afterEach` removes cacheDir.
		try {
			// Interrupt c8ctl mid-start (SIGTERM) as soon as the launcher has
			// written all three .process pidfiles (it runs with cwd=installDir),
			// so the cluster is live and tracked before the interruption lands.
			// The timeout is a safety bound only; waiting it out instead of
			// interrupting on this signal made the test take 30 s (#1008).
			const pidfilesWritten = () =>
				["camunda", "connectors", "connectors-sales"].every((name) =>
					existsSync(join(installDir, `${name}.process`)),
				);
			const start = await c8SignalledWhen(
				{
					env: {
						C8RUN_CACHE_DIR: cacheDir,
						C8CTL_OUTPUT_MODE: "text",
						NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
						TEST_HEALTH: "UP",
					},
					timeout: 30_000,
					signal: "SIGTERM",
					when: pidfilesWritten,
				},
				"cluster",
				"start",
				"8.10.1",
				"--port=9091",
			);
			assert.ok(
				pidfilesWritten(),
				"hanging launcher wrote its .process pidfiles",
			);
			assert.notEqual(start.status, 0, start.stderr);

			// The interrupted start left live .process pidfiles behind; the port
			// must already be recorded so status serves the custom-port URLs.
			assert.equal(readRecord().port, 9091);
			const status = await cluster("UP", "status");
			assert.match(
				status.stdout,
				/Operate:\s+http:\/\/localhost:9091\/operate/,
			);
			assert.doesNotMatch(status.stdout, /localhost:8080/);
		} finally {
			// Reap every fixture process the launcher recorded (itself included).
			if (existsSync(fixturePids)) {
				for (const line of readFileSync(fixturePids, "utf8").split("\n")) {
					const pid = Number(line.trim());
					if (Number.isInteger(pid) && pid > 0) {
						try {
							process.kill(pid);
						} catch {
							// Already exited.
						}
					}
				}
			}
		}
	});
});

describe("failed start keeps the background alias hint", () => {
	let cacheDir: string;

	beforeEach(() => {
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-failed-start-hint-"));
		const exe = process.platform === "win32" ? "c8run.exe" : "c8run";
		for (const segments of [
			["c8run-8.9", "c8run-8.9.29"],
			["c8run-8.10.4", "c8run-8.10.4"],
		]) {
			mkdirSync(join(cacheDir, ...segments), { recursive: true });
			writeFileSync(join(cacheDir, ...segments, exe), "fixture executable");
		}
		writeFileSync(join(cacheDir, "alias-stable.resolved"), "8.9");
		writeFileSync(
			join(cacheDir, "launcher.mjs"),
			`import { writeFileSync } from 'node:fs';
writeFileSync(process.env.C8RUN_CACHE_DIR + '/launched', '');
console.error('failed to get JAVA_HOME');
process.exitCode = 7;
`,
		);
		writeFileSync(
			join(cacheDir, "preload.mjs"),
			`import childProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
const cacheDir = process.env.C8RUN_CACHE_DIR;
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => command.startsWith(join(cacheDir, 'c8run-8.9'))
  ? spawn(process.execPath, [join(cacheDir, 'launcher.mjs'), ...args], options)
  : spawn(command, args, options);
syncBuiltinESMExports();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
globalThis.fetch = async (url) => {
  if (!String(url).endsWith('/c8run/')) return new Response('', { status: 404 });
  // Answer only after the launcher has failed, so the hint is still in flight
  // when the failed start would exit.
  while (!existsSync(join(cacheDir, 'launched'))) await sleep(10);
  await sleep(300);
  return new Response('<a href="8.9/"></a><a href="8.9.0/"></a><a href="8.10/"></a><a href="8.10.4/"></a>');
};`,
		);
	});

	afterEach(() => {
		rmSync(cacheDir, { recursive: true, force: true });
	});

	test("prints the hint, advances the installed alias and keeps the exit code", async () => {
		const result = await c8WithEnv(
			{
				C8RUN_CACHE_DIR: cacheDir,
				C8CTL_OUTPUT_MODE: "text",
				NODE_OPTIONS: `--import ${pathToFileURL(join(cacheDir, "preload.mjs")).href}`,
			},
			"cluster",
			"start",
		);

		assert.equal(result.status, 7, result.stderr);
		assert.match(result.stderr, /failed to get JAVA_HOME/);
		assert.match(
			result.stdout + result.stderr,
			/"stable" now resolves to 8\.10, which is already installed/,
		);
		assert.equal(
			readFileSync(join(cacheDir, "alias-stable.resolved"), "utf-8").trim(),
			"8.10",
		);
	});
});
