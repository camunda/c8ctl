/**
 * `--dry-run` must preview, not run, the destructive cluster subcommands
 * (`stop`, `stop --purge`, `purge`, `delete`, `install`) — #927.
 */

import assert from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";
import { pollUntilValue } from "../utils/polling.ts";

// @ts-expect-error — JS plugin has no declaration file
const plugin = await import("../../default-plugins/cluster/c8ctl-plugin.js");

describe("CLI behavioural: cluster --dry-run changes nothing", () => {
	let server: Server;
	let requests = 0;
	let baseUrl: string;
	let cacheDir: string;
	const version = "8.10.13";

	before(async () => {
		server = createServer((_req, res) => {
			requests++;
			res.writeHead(404);
			res.end();
		});
		baseUrl = `http://127.0.0.1:${await listenOnLoopback(server)}/c8run/`;
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-dry-run-"));
		mkdirSync(join(cacheDir, `c8run-${version}`, "camunda-data"), {
			recursive: true,
		});
		mkdirSync(
			join(cacheDir, `c8run-${version}`, `camunda-zeebe-${version}`, "data"),
			{ recursive: true },
		);
	});

	after(() => {
		server.close();
		rmSync(cacheDir, { recursive: true, force: true });
	});

	const cases: string[][] = [
		["purge", version],
		["delete", version],
		["install", version],
		["stop", version],
		["stop", version, "--purge"],
	];

	for (const args of cases) {
		for (const position of ["before", "after"] as const) {
			test(`cluster ${args.join(" ")} (--dry-run ${position})`, async () => {
				const argv =
					position === "before"
						? ["--dry-run", "cluster", ...args]
						: ["cluster", ...args, "--dry-run"];
				const result = await c8WithEnv(
					{ C8RUN_CACHE_DIR: cacheDir, C8CTL_C8RUN_DOWNLOAD_URL: baseUrl },
					...argv,
				);
				assert.strictEqual(result.status, 0, result.stderr);
				const line = result.stdout
					.split("\n")
					.find((l) => l.includes('"dryRun"'));
				assert.ok(line, `expected preview, got:\n${result.stdout}`);
				const preview = JSON.parse(line);
				assert.strictEqual(preview.dryRun, true);
				assert.strictEqual(preview.command, `cluster ${args[0]}`);
				if (args[0] === "stop") {
					assert.strictEqual(preview.purge, args.includes("--purge"));
					// Nothing is running, so a real stop would act on nothing.
					assert.strictEqual(preview.version, null);
				} else {
					assert.strictEqual(preview.version, version);
				}
				assert.ok(
					existsSync(join(cacheDir, `c8run-${version}`, "camunda-data")),
				);
				assert.ok(
					existsSync(
						join(
							cacheDir,
							`c8run-${version}`,
							`camunda-zeebe-${version}`,
							"data",
						),
					),
				);
				assert.strictEqual(requests, 0, "must not contact the download server");
			});
		}
	}
});

describe("CLI behavioural: cluster --dry-run resolves targets like the real command", () => {
	let server: Server;
	let baseUrl: string;
	let cacheDir: string;
	let requests = 0;

	before(async () => {
		server = createServer((_req, res) => {
			requests++;
			res.writeHead(200, { "content-type": "text/html" });
			res.end('<a href="8.9/">8.9/</a><a href="8.10/">8.10/</a>');
		});
		baseUrl = `http://127.0.0.1:${await listenOnLoopback(server)}/c8run/`;
	});

	after(() => {
		server.close();
	});

	const run = async (...argv: string[]) => {
		const result = await c8WithEnv(
			{ C8RUN_CACHE_DIR: cacheDir, C8CTL_C8RUN_DOWNLOAD_URL: baseUrl },
			...argv,
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const line = result.stdout.split("\n").find((l) => l.includes('"dryRun"'));
		assert.ok(line, `expected preview, got:\n${result.stdout}`);
		return JSON.parse(line);
	};

	for (const sub of ["install", "purge", "delete"]) {
		for (const alias of ["stable", "alpha"]) {
			test(`cluster ${sub} ${alias} --dry-run resolves the alias without writing the alias cache`, async () => {
				cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-dry-run-alias-"));
				try {
					const preview = await run("cluster", sub, alias, "--dry-run");
					assert.strictEqual(preview.version, "8.10");
					assert.strictEqual(preview.requestedVersion, alias);
					assert.strictEqual(preview.installDir, join(cacheDir, "c8run-8.10"));
					assert.ok(
						!existsSync(join(cacheDir, `alias-${alias}.resolved`)),
						"dry-run must not persist the alias mapping",
					);
				} finally {
					rmSync(cacheDir, { recursive: true, force: true });
				}
			});
		}
	}

	for (const sub of ["secrets", "physical-tenants"]) {
		test(`cluster ${sub} --c8-version stable --dry-run neither creates nor changes the alias mapping`, async () => {
			cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-dry-run-local-"));
			try {
				const aliasFile = join(cacheDir, "alias-stable.resolved");
				const argv = [
					"cluster",
					sub,
					"--c8-version",
					"stable",
					"list",
					"--dry-run",
				];
				const preview = await run(...argv);
				assert.deepStrictEqual(preview.args, ["list"]);
				assert.ok(
					!existsSync(aliasFile),
					"dry-run must not create the alias mapping",
				);
				writeFileSync(aliasFile, "8.7");
				await run(...argv);
				assert.strictEqual(
					readFileSync(aliasFile, "utf8"),
					"8.7",
					"dry-run must not change the alias mapping",
				);
			} finally {
				rmSync(cacheDir, { recursive: true, force: true });
			}
		});
	}

	const exe = process.platform === "win32" ? "c8run.exe" : "c8run";
	const installBuild = (dir: string, build: string) => {
		mkdirSync(join(dir, build), { recursive: true });
		writeFileSync(join(dir, build, exe), "");
	};

	test("cluster start 8.10 --dry-run reports the cached patch build", async () => {
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-dry-run-start-"));
		try {
			installBuild(join(cacheDir, "c8run-8.10"), "c8run-8.10.3");
			const before = requests;
			const preview = await run("cluster", "start", "8.10", "--dry-run");
			assert.strictEqual(preview.version, "8.10");
			assert.strictEqual(preview.requestedVersion, "8.10");
			assert.strictEqual(preview.cachedVersion, "8.10.3");
			assert.strictEqual(preview.note, undefined);
			assert.strictEqual(requests, before, "no network access");
		} finally {
			rmSync(cacheDir, { recursive: true, force: true });
		}
	});

	test("cluster start 8.10 --dry-run reports null with a note when nothing is cached", async () => {
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-dry-run-start-empty-"));
		try {
			const preview = await run("cluster", "start", "8.10", "--dry-run");
			assert.strictEqual(preview.cachedVersion, null);
			assert.match(preview.note, /not cached/);
			assert.ok(!existsSync(join(cacheDir, "c8run-8.10")), "no install");
		} finally {
			rmSync(cacheDir, { recursive: true, force: true });
		}
	});

	test("cluster start stable --dry-run rejects a cached prerelease build", async () => {
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-dry-run-start-stable-"));
		try {
			installBuild(join(cacheDir, "c8run-8.10"), "c8run-8.10.0-alpha1");
			const preview = await run("cluster", "start", "stable", "--dry-run");
			assert.strictEqual(preview.version, "8.10");
			assert.strictEqual(preview.requestedVersion, "stable");
			assert.strictEqual(preview.cachedVersion, null);
			assert.match(preview.note, /prerelease/);
			assert.doesNotMatch(preview.note, /would refuse/);
		} finally {
			rmSync(cacheDir, { recursive: true, force: true });
		}
	});

	test("cluster start stable --dry-run reports the refusal when a cached prerelease holds cluster data", async () => {
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-dry-run-start-stable-data-"));
		try {
			const install = join(cacheDir, "c8run-8.10");
			installBuild(install, "c8run-8.10.0-alpha1");
			mkdirSync(join(install, "c8run-8.10.0-alpha1", "camunda-data"));
			const preview = await run("cluster", "start", "stable", "--dry-run");
			assert.strictEqual(preview.cachedVersion, null);
			assert.match(preview.note, /would refuse/);
			assert.match(preview.note, /cluster purge 8\.10/);
		} finally {
			rmSync(cacheDir, { recursive: true, force: true });
		}
	});

	test("cluster start stable --dry-run reports the refusal for data without a launcher", async () => {
		cacheDir = mkdtempSync(
			join(tmpdir(), "c8ctl-dry-run-start-stable-nolauncher-"),
		);
		try {
			mkdirSync(join(cacheDir, "c8run-8.10", "camunda-data"), {
				recursive: true,
			});
			const preview = await run("cluster", "start", "stable", "--dry-run");
			assert.strictEqual(preview.cachedVersion, null);
			assert.match(preview.note, /no c8run launcher/);
		} finally {
			rmSync(cacheDir, { recursive: true, force: true });
		}
	});

	for (const layout of ["root", "c8run"]) {
		test(`resolveCachedStartVersion reports an unknown patch for a launcher in the ${layout} layout`, () => {
			const dir = mkdtempSync(join(tmpdir(), "c8ctl-cached-start-layout-"));
			try {
				const install = join(dir, "c8run-8.10");
				if (layout === "root") {
					mkdirSync(install, { recursive: true });
					writeFileSync(join(install, exe), "");
				} else {
					installBuild(install, "c8run");
				}
				const result = plugin.resolveCachedStartVersion(dir, "8.10");
				assert.strictEqual(result.cachedVersion, null);
				assert.match(result.note, /exact patch build is unknown/);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	test("resolveCachedStartVersion rejects a prerelease build for stable", () => {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-cached-start-"));
		try {
			installBuild(join(dir, "c8run-8.10"), "c8run-8.10.0-alpha1");
			assert.deepStrictEqual(plugin.resolveCachedStartVersion(dir, "8.10"), {
				cachedVersion: "8.10.0-alpha1",
				note: null,
			});
			const ga = plugin.resolveCachedStartVersion(dir, "8.10", {
				requireGA: true,
			});
			assert.strictEqual(ga.cachedVersion, null);
			assert.match(ga.note, /prerelease/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("cluster stop 8.10 --purge --dry-run previews the running installation", async () => {
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-dry-run-stop-"));
		try {
			const dir = join(cacheDir, "c8run-8.10.5");
			mkdirSync(dir, { recursive: true });
			// The test process itself is a live PID.
			writeFileSync(join(dir, "camunda.process"), String(process.pid));
			const preview = await run(
				"cluster",
				"stop",
				"8.10",
				"--purge",
				"--dry-run",
			);
			assert.strictEqual(preview.version, "8.10.5");
			assert.strictEqual(preview.requestedVersion, "8.10");
			assert.strictEqual(preview.installDir, dir);
			assert.strictEqual(preview.purge, true);
			assert.ok(existsSync(join(dir, "camunda.process")));
		} finally {
			rmSync(cacheDir, { recursive: true, force: true });
		}
	});

	test("cluster stop --purge --dry-run previews a process tracked only by cluster.pids", async () => {
		const canFingerprint =
			plugin.platformSupportsProcessSignature() &&
			!plugin.processSignatureQueryUnavailable();
		// A recorded PID is only trusted with its start signature, so wait for a
		// real one (bounded) and fail on timeout rather than skipping the test.
		const signature = canFingerprint
			? await pollUntilValue(
					async () => plugin.processStartSignature(process.pid) || undefined,
					30_000,
					100,
					`process start signature for PID ${process.pid}`,
				)
			: plugin.processSignatureQueryUnavailable()
				? plugin.unverifiedSignature()
				: null;
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-dry-run-stop-record-"));
		try {
			const dir = join(cacheDir, "c8run-8.10.7");
			mkdirSync(dir, { recursive: true });
			// No .process pidfiles and no active marker: only the durable record.
			writeFileSync(
				join(cacheDir, "cluster.pids"),
				JSON.stringify({
					version: "8.10.7",
					pids: [process.pid],
					signatures: signature ? { [process.pid]: signature } : {},
				}),
			);
			const preview = await run(
				"cluster",
				"stop",
				"8.10",
				"--purge",
				"--dry-run",
			);
			assert.strictEqual(preview.version, "8.10.7");
			assert.strictEqual(preview.installDir, dir);
			assert.ok(existsSync(join(cacheDir, "cluster.pids")));
		} finally {
			rmSync(cacheDir, { recursive: true, force: true });
		}
	});

	test("cluster stop --purge --dry-run previews null when live processes span installations", async () => {
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-dry-run-stop-mixed-"));
		try {
			for (const v of ["8.10.5", "8.10.6"]) {
				const dir = join(cacheDir, `c8run-${v}`);
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "camunda.process"), String(process.pid));
			}
			writeFileSync(join(cacheDir, "cluster.version"), "8.10.5");
			const preview = await run(
				"cluster",
				"stop",
				"8.10",
				"--purge",
				"--dry-run",
			);
			assert.strictEqual(preview.version, null);
			assert.strictEqual(preview.installDir, null);
		} finally {
			rmSync(cacheDir, { recursive: true, force: true });
		}
	});
});

describe("cluster delete/purge act on exactly the previewed installation (#927)", () => {
	const version = "8.10.13";
	// A pid that cannot be alive, like an interrupted install's dead owner.
	const deadPid = 2 ** 22 + 1;

	function setup(): string {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-plan-"));
		const backup = join(dir, `.replaced-c8run-${version}-${deadPid}`);
		mkdirSync(join(backup, "camunda-data"), { recursive: true });
		writeFileSync(join(backup, "marker"), "backup");
		return dir;
	}

	test("preview and delete name the same interrupted-install backup", async () => {
		const dir = setup();
		try {
			const env = { C8RUN_CACHE_DIR: dir };
			const dry = await c8WithEnv(
				env,
				"--dry-run",
				"cluster",
				"delete",
				version,
			);
			assert.strictEqual(dry.status, 0, dry.stderr);
			const line = dry.stdout.split("\n").find((l) => l.includes('"dryRun"'));
			assert.ok(line, dry.stdout);
			const preview = JSON.parse(line);
			assert.strictEqual(preview.source, "recoverable-backup");
			assert.strictEqual(
				preview.sourceDir,
				join(dir, `.replaced-c8run-${version}-${deadPid}`),
			);
			assert.strictEqual(preview.installDir, join(dir, `c8run-${version}`));
			assert.ok(existsSync(preview.sourceDir), "dry-run must not restore");

			const plan = await plugin.planInstallTarget(dir, version, {
				persist: false,
			});
			assert.deepStrictEqual(
				{ installDir: plan.installDir, sourceDir: plan.sourceDir },
				{ installDir: preview.installDir, sourceDir: preview.sourceDir },
			);

			const real = await c8WithEnv(env, "cluster", "delete", version);
			assert.strictEqual(real.status, 0, real.stderr);
			assert.ok(!existsSync(preview.installDir));
			assert.ok(!existsSync(preview.sourceDir));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a state change between resolution and execution aborts", async () => {
		const dir = setup();
		try {
			const plan = await plugin.planInstallTarget(dir, version, {
				persist: false,
			});
			// Another install lands in place of the backup that was resolved.
			const other = join(dir, `c8run-${version}`);
			mkdirSync(join(other, "camunda-data"), { recursive: true });
			plugin.sweepStaleInstallDirs(dir);
			assert.throws(() => plugin.assertPlanCurrent(plan), /changed on disk/);
			await assert.rejects(
				() => plugin.deleteVersion(dir, version, plan),
				/changed on disk/,
			);
			await assert.rejects(
				() => plugin.purgeClusterData(dir, version, plan),
				/changed on disk/,
			);
			assert.ok(existsSync(join(other, "camunda-data")), "nothing deleted");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a conflicting install found at apply time preserves the planned backup", async () => {
		const dir = setup();
		try {
			const plan = await plugin.planInstallTarget(dir, version, {
				persist: false,
			});
			// Another install lands before the plan is applied.
			const other = join(dir, `c8run-${version}`);
			mkdirSync(join(other, "camunda-data"), { recursive: true });
			assert.throws(() => plugin.applyPlan(dir, plan), /changed on disk/);
			for (const act of [plugin.deleteVersion, plugin.purgeClusterData]) {
				await assert.rejects(() => act(dir, version, plan), /changed on disk/);
			}
			assert.ok(
				existsSync(join(plan.sourceDir, "camunda-data")),
				"the planned backup and its data survive",
			);
			assert.ok(existsSync(join(other, "camunda-data")), "nothing deleted");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	for (const mapping of ["8.9", "8.9.3"]) {
		test(`an alias mapped to a backup-only install (${mapping}) resolves to it`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "c8ctl-plan-"));
			try {
				const backup = join(dir, `.replaced-c8run-8.9.3-${deadPid}`);
				const exe = process.platform === "win32" ? "c8run.exe" : "c8run";
				mkdirSync(join(backup, "c8run-8.9.3"), { recursive: true });
				writeFileSync(join(backup, "c8run-8.9.3", exe), "");
				writeFileSync(join(dir, "alias-stable.resolved"), mapping);
				const plan = await plugin.planInstallTarget(dir, "stable", {
					persist: false,
				});
				assert.strictEqual(plan.version, "8.9.3");
				assert.strictEqual(plan.source, "recoverable-backup");
				assert.strictEqual(plan.sourceDir, backup);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	for (const [layout, canonical, sub] of [
		["root-level backup", false, ""],
		["nested backup", false, "c8run"],
		["nested canonical", true, "c8run"],
	] as const)
		for (const [mapping, expected] of [
			["8.10.0-alpha1", false],
			["8.9.3", true],
		] as const) {
			test(`stable on a ${layout} launcher (${mapping}) uses the canonical build name`, () => {
				const dir = mkdtempSync(join(tmpdir(), "c8ctl-plan-"));
				try {
					const backup = canonical
						? join(dir, `c8run-${mapping}`)
						: join(dir, `.replaced-c8run-${mapping}-${deadPid}`);
					const exe = process.platform === "win32" ? "c8run.exe" : "c8run";
					mkdirSync(join(backup, sub), { recursive: true });
					writeFileSync(join(backup, sub, exe), "");
					writeFileSync(join(dir, "alias-stable.resolved"), mapping);
					const resolved = plugin._findInstalledAliasTarget(
						dir,
						mapping,
						"stable",
						{
							includeRecoverable: true,
						},
					);
					assert.strictEqual(resolved === mapping, expected);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			});
		}

	test("an unchanged restored backup passes the check", async () => {
		const dir = setup();
		try {
			const plan = await plugin.planInstallTarget(dir, version, {
				persist: false,
			});
			plugin.sweepStaleInstallDirs(dir);
			plugin.assertPlanCurrent(plan);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
