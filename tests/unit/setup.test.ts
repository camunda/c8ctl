/**
 * Behavioural tests for `c8ctl setup` (c8ctl setup). Helpers live in
 * tests/utils/setup-cli.ts.
 *
 * The suite is split over three files because one file ran ~100 sequential
 * subprocess tests (each spawning nested CLI children) and was the long
 * pole of the unit run: under load it exceeded its time budget while the
 * other files finished. Separate files run in parallel test processes and
 * get their own isolated data directory.
 */

import assert from "node:assert";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { isRecord } from "../../src/core/index.ts";
import { c8, c8WithOptions } from "../utils/cli.ts";
import {
	CLI,
	FAKE_TTY,
	plantC8RunInstall,
	runInteractive,
	runWithOrderedOutput,
	SETUP_GUIDE_URL,
	stepLine,
	stubbedExecution,
} from "../utils/setup-cli.ts";

describe("c8ctl setup", () => {
	test("is registered: prints the plan as JSON and exits 0", async () => {
		const result = await c8("setup");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		const payload = JSON.parse(result.stdout);
		assert.strictEqual(payload.command, "setup");
		assert.strictEqual(payload.preview, true);
		assert.strictEqual(payload.components.length, 6);
		assert.strictEqual(payload.steps.length, 8);
		assert.strictEqual(payload.steps[0].title, "Check prerequisites");
		const docsMcp = payload.components.find(
			(c: { id: string }) => c.id === "docs-mcp",
		);
		assert.strictEqual(docsMcp.selected, false);
		assert.strictEqual(docsMcp.group, "AI-assisted development");
		const cluster = payload.components.find(
			(c: { id: string }) => c.id === "cluster",
		);
		assert.strictEqual(cluster.group, "Essentials");
	});

	test("JSON mode never executes: it prints the plan only", async () => {
		const stub = stubbedExecution();
		try {
			const result = await c8WithOptions(
				{ nodeArgs: stub.options.nodeArgs, cwd: stub.cwd },
				"setup",
				"--yes",
			);
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const payload = JSON.parse(result.stdout);
			assert.strictEqual(payload.command, "setup");
			assert.strictEqual(payload.blueprint, "rocket-launch");
			// Nothing was scaffolded, though --yes would execute in text mode.
			assert.ok(!existsSync(join(stub.cwd, "rocket-launch")));
		} finally {
			stub.cleanup();
		}
	});

	test("setup execution limits PATH to fixture executables", () => {
		const stub = stubbedExecution();
		try {
			assert.strictEqual(stub.options.env.PATH, join(stub.cwd, "bin"));
		} finally {
			stub.cleanup();
		}
	});

	test("text mode prints the welcome banner and stops without a go-ahead", async () => {
		const result = await c8WithOptions(
			{ env: { C8CTL_OUTPUT_MODE: "text" } },
			"setup",
		);
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		const guideIndex = result.stdout.indexOf(`Setup guide: ${SETUP_GUIDE_URL}`);
		const welcomeIndex = result.stdout.indexOf("Welcome to Camunda 8");
		assert.ok(
			guideIndex >= 0 && guideIndex < welcomeIndex,
			"setup guide should print before the welcome banner",
		);
		assert.match(result.stdout, /Welcome to Camunda 8/);
		// No plan preview: the step report is the only step listing.
		assert.doesNotMatch(result.stdout, /Here's what c8ctl setup will do/);
		// Without --yes or an interactive selection nothing is executed.
		assert.match(result.stdout, /Nothing was installed\./);
		assert.match(result.stdout, /c8ctl setup --yes/);
		// Non-interactive output is plain: no ANSI escapes on stdout.
		assert.strictEqual(result.stdout, stripVTControlCharacters(result.stdout));
	});

	test("--dry-run emits a JSON preview without running anything", async () => {
		const result = await c8("setup", "--dry-run");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		const payload = JSON.parse(result.stdout);
		assert.strictEqual(payload.dryRun, true);
		assert.strictEqual(payload.command, "setup");
		assert.ok(Array.isArray(payload.steps));
	});

	test("--dry-run reports the default blueprint", async () => {
		const result = await c8("setup", "--dry-run");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		const payload = JSON.parse(result.stdout);
		assert.strictEqual(payload.blueprint, "rocket-launch");
	});

	test("--no-modeler deselects the modeler component", async () => {
		const result = await c8("setup", "--no-modeler");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		const payload = JSON.parse(result.stdout);
		const modeler = payload.components.find(
			(c: { id: string }) => c.id === "modeler",
		);
		assert.strictEqual(modeler.selected, false);
		const modelerStep = payload.steps.find(
			(s: { title: string }) => s.title === "Install Desktop Modeler",
		);
		assert.strictEqual(modelerStep.status, "skipped");
	});

	test("--no-modeler wins over --modeler", async () => {
		const result = await c8("setup", "--modeler", "--no-modeler");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		const payload = JSON.parse(result.stdout);
		const modeler = payload.components.find(
			(c: { id: string }) => c.id === "modeler",
		);
		assert.strictEqual(modeler.selected, false);
	});

	test("--help documents the command", async () => {
		const result = await c8WithOptions(
			{ env: { C8CTL_OUTPUT_MODE: "text" } },
			"setup",
			"--help",
		);
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		assert.match(
			result.stdout,
			/Guided first-run setup: install a local cluster/,
		);
	});

	test("help setup shows the detailed page with notes and flags", async () => {
		const result = await c8WithOptions(
			{ env: { C8CTL_OUTPUT_MODE: "text" } },
			"help",
			"setup",
		);
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		// setup is a default plugin: the host renders the plugin help shape.
		assert.match(result.stdout, /c8ctl setup — Guided first-run setup/);
		assert.match(result.stdout, /\(plugin: c8ctl-plugin-setup /);
		assert.match(result.stdout, /Nothing is installed without your say\./);
		assert.match(result.stdout, /\[SUCCESS\]/);
		assert.match(result.stdout, /\[WARNING\]/);
		assert.match(result.stdout, /\[SKIPPED\]/);
		assert.match(result.stdout, /--no-modeler/);
		assert.match(result.stdout, /--remove/);
		// The stop-only opt-in is retired: --remove tears the cluster down.
		assert.doesNotMatch(result.stdout, /--stop-cluster/);
		assert.match(result.stdout, /runtime data and downloaded binaries/);
		// Removal delegates to the owning commands; Modeler is now included.
		assert.match(
			result.stdout,
			/mcp uninstall, skills uninstall, and modeler uninstall/,
		);
		assert.doesNotMatch(result.stdout, /Desktop Modeler is not removed/);
		// The documented exit-code contract.
		assert.match(result.stdout, /Exit code 0/);
		assert.match(result.stdout, /Exit code 1: arguments failed validation/);
		assert.match(result.stdout, /Setup always uses the Rocket Launch example/);
		// The setup blueprint has no standalone CLI flag.
		assert.doesNotMatch(result.stdout, /--blueprint/);
	});

	test("help plugins lists setup and help examples shows its examples", async () => {
		const result = await c8WithOptions(
			{ env: { C8CTL_OUTPUT_MODE: "text" } },
			"help",
			"plugins",
		);
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		// setup is a default plugin: listed with its summary under the loaded
		// plugin commands; its examples live in `help examples setup`.
		assert.match(
			result.stdout,
			/Loaded plugin commands:[\s\S]*setup\s+Guided first-run setup for local Camunda 8 development/,
		);
		const examples = await c8WithOptions(
			{ env: { C8CTL_OUTPUT_MODE: "text" } },
			"help",
			"examples",
			"setup",
		);
		assert.strictEqual(examples.status, 0, examples.stderr + examples.stdout);
		assert.match(examples.stdout, /c8ctl setup --yes/);
		assert.match(examples.stdout, /c8ctl setup --remove/);
	});

	test("completion lists the setup verb", async () => {
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		assert.match(result.stdout, /setup/);
		assert.match(result.stdout, /--remove/);
		assert.doesNotMatch(result.stdout, /--stop-cluster/);
	});

	test("--yes reports every selected and skipped step", async () => {
		const capture = join(
			mkdtempSync(join(tmpdir(), "c8ctl-setup-capture-")),
			"capture.json",
		);
		const stub = stubbedExecution({ capture });
		// A preselected tenant must not leak into the local deployment:
		// setup pins the local cluster's default tenant.
		stub.options.env.CAMUNDA_DEFAULT_TENANT_ID = "remote-tenant";
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			assert.doesNotMatch(result.stderr, /What should we set up/);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			const guideIndex = out.indexOf(`Setup guide: ${SETUP_GUIDE_URL}`);
			const firstStepIndex = out.indexOf("Check prerequisites");
			assert.ok(
				guideIndex >= 0 && guideIndex < firstStepIndex,
				"setup guide should print before the first setup step",
			);
			// The machine inventory prints before the first step.
			const inventoryIndex = out.indexOf("Found on this machine:");
			assert.ok(
				inventoryIndex >= 0 && inventoryIndex < firstStepIndex,
				"the machine inventory should print before the first setup step",
			);
			assert.match(out, /Local cluster: not running/);
			stepLine(out, "Check prerequisites", "SUCCESS");
			stepLine(out, "Start the local cluster", "SUCCESS");
			// The stub's Modeler is already installed, so the step reuses it.
			stepLine(out, "Install Desktop Modeler", "REUSED");
			assert.match(
				out,
				/Already installed at \/Applications\/Camunda Modeler\.app\./,
			);
			stepLine(out, "Create the blueprint project", "SUCCESS");
			stepLine(out, "Deploy and start the process", "WARNING");
			stepLine(out, "Install AI assistant skills", "SUCCESS");
			stepLine(out, "Configure the cluster MCP server", "SUCCESS");
			stepLine(out, "Configure the docs MCP server", "SKIPPED");
			assert.match(out, /Reason: Not selected\./);
			assert.match(out, /Next: c8ctl mcp install --docs/);
			// A step without additional info collapses to a single line…
			assert.doesNotMatch(out, /^ {2}Start the local cluster$/m);
			// …while a step with useful lines shows them between its title
			// and its status line.
			assert.match(out, /^ {2}Install AI assistant skills$/m);
			assert.match(out, /Checking Camunda skills \(camunda\/skills\) for /);
			assert.match(out, /MCP configuration: /);
			// A successful child's stderr warnings stay actionable — the
			// deploy child's failed version check warns even on success.
			assert.match(out, /Could not reach the server to check its version/);
			// Everything else is held back: no c8run chatter, no progress
			// percentages, no deploy progress, no prerequisite checklist.
			assert.doesNotMatch(out, /\/\/>/);
			assert.doesNotMatch(out, /Downloading Camunda/);
			assert.doesNotMatch(out, /Cluster is ready!/);
			assert.doesNotMatch(out, /Deploying \d+ resource/);
			assert.doesNotMatch(out, /Deployment successful/);
			assert.doesNotMatch(out, /✓ Network access/);
			// Deploy and start is the last step of the run.
			const deployAt = out.indexOf("Deploy and start the process");
			const clusterMcpAt = out.indexOf("Configure the cluster MCP server");
			assert.ok(
				deployAt > clusterMcpAt,
				"the deploy step must come after the MCP step",
			);
			// The completion instructions are a distinct block, not status lines.
			assert.match(out, /What's next/);
			assert.match(out, /Project: .*rocket-launch/);
			assert.match(
				out,
				/Guide: https:\/\/docs\.camunda\.io\/docs\/guides\/getting-started-hello-world\//,
			);
			assert.match(
				out,
				/Operate: http:\/\/localhost:8080\/operate \(demo\/demo\)/,
			);
			// The box is actionable: setup already started an instance, and
			// the box deeplinks it in Operate (naming the local credentials)
			// and gives the CLI commands that inspect it and start another.
			assert.match(out, /Process instance is running on the local cluster\./);
			assert.match(
				out,
				/Watch it:\s+http:\/\/localhost:8080\/operate\/processes\/2251799813686751/,
			);
			assert.match(out, /\(login using demo \/ demo as username \/ password\)/);
			// The profile and tenant are pinned: the session or environment
			// may otherwise select a remote cluster or tenant.
			assert.match(
				out,
				/Inspect it:\s+c8ctl get process-instance 2251799813686751 --profile local/,
			);
			assert.match(out, /Use tenant:\s+c8ctl use tenant "<default>"/);
			assert.ok(
				out.indexOf('Use tenant: c8ctl use tenant "<default>"') <
					out.indexOf("Run again:"),
				"the tenant must be pinned before the follow-up run command",
			);
			// The run path is quoted — the working directory may contain
			// spaces — and the rerun carries the same start variables
			// setup used, so the mission decision cannot incident.
			assert.match(
				out,
				/Run again:\s+c8ctl run ".*rocket-launch[/\\]rocket-launch\.bpmn" --profile local --variables '\{"missionName":"Apollo","fuelLevel":80\}'/,
			);
			assert.doesNotMatch(out, /&&/);
			assert.match(
				out,
				/Setup finished with warnings: 1 warning, 6 completed, 1 skipped\./,
			);
			// The project was scaffolded into the working directory.
			assert.ok(
				existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
				"blueprint was not scaffolded",
			);
			// The cluster MCP server was written into the fixture harness
			// (CLAUDE_CONFIG_DIR is pinned into the fixture home).
			const mcpConfig: unknown = JSON.parse(
				readFileSync(join(stub.home, ".claude", ".claude.json"), "utf-8"),
			);
			assert.ok(isRecord(mcpConfig) && isRecord(mcpConfig.mcpServers));
			assert.ok(isRecord(mcpConfig.mcpServers.camunda));
			// The Rocket Launch model needs mission inputs to run through;
			// setup starts the instance with the blueprint's variables.
			const request: unknown = JSON.parse(readFileSync(capture, "utf-8"));
			assert.ok(isRecord(request), "capture is not an object");
			assert.strictEqual(request.processDefinitionId, "rocket-launch");
			assert.strictEqual(
				request.tenantId,
				"<default>",
				"a preselected tenant leaked into the local deployment",
			);
			assert.deepStrictEqual(request.variables, {
				missionName: "Apollo",
				fuelLevel: 80,
			});
		} finally {
			stub.cleanup();
		}
	});

	test("--yes --no-modeler runs every other step and still produces the full state", async () => {
		const stub = stubbedExecution();
		try {
			const result = await c8WithOptions(
				stub.options,
				"setup",
				"--yes",
				"--no-modeler",
			);
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Check prerequisites", "SUCCESS");
			stepLine(out, "Start the local cluster", "SUCCESS");
			stepLine(out, "Install Desktop Modeler", "SKIPPED");
			stepLine(out, "Create the blueprint project", "SUCCESS");
			stepLine(out, "Deploy and start the process", "WARNING");
			stepLine(out, "Install AI assistant skills", "SUCCESS");
			stepLine(out, "Configure the cluster MCP server", "SUCCESS");
			assert.match(out, /Reason: Not selected\./);
			assert.match(out, /Next: c8ctl modeler install/);
			assert.match(
				out,
				/Setup finished with warnings: 1 warning, 5 completed, 2 skipped\./,
			);
			// The remaining steps still leave their state behind.
			assert.ok(
				existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
				"blueprint was not scaffolded",
			);
			const mcpConfig: unknown = JSON.parse(
				readFileSync(join(stub.home, ".claude", ".claude.json"), "utf-8"),
			);
			assert.ok(isRecord(mcpConfig) && isRecord(mcpConfig.mcpServers));
			assert.ok(isRecord(mcpConfig.mcpServers.camunda));
		} finally {
			stub.cleanup();
		}
	});

	test("a failed prerequisite exits 1, keeps eligible steps running, and skips the deploy finale", async () => {
		const stub = stubbedExecution();
		// Inside the stub sandbox, so its cleanup removes the file.
		const capture = join(stub.cwd, "capture.json");
		stub.options.env.C8CTL_SETUP_STUB_CAPTURE = capture;
		// A download URL that cannot work fails the network prerequisite
		// before any fetch — deterministic and offline.
		stub.options.env.C8CTL_C8RUN_DOWNLOAD_URL = "file:///nope";
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 1, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Check prerequisites", "ERROR");
			// The failed check's own diagnostics surface with the step.
			assert.match(out, /✗ Network access: Cannot use file:\/\/\/nope/);
			assert.match(out, /unsupported protocol file:/);
			assert.match(
				out,
				/C8CTL_C8RUN_DOWNLOAD_URL points the download at a mirror/,
			);
			assert.match(out, /To set up Camunda by hand instead:/);
			// Steps without a dependency on the prerequisite check still run.
			stepLine(out, "Start the local cluster", "SUCCESS");
			stepLine(out, "Create the blueprint project", "SUCCESS");
			stepLine(out, "Install AI assistant skills", "SUCCESS");
			stepLine(out, "Configure the cluster MCP server", "SUCCESS");
			// The finale requires a clean run: no first process on a broken
			// setup.
			stepLine(out, "Deploy and start the process", "SKIPPED");
			assert.match(out, /needs: all previous steps to succeed/);
			assert.match(out, /Setup finished with 1 failed step/);
			assert.ok(
				!existsSync(capture),
				"no process instance may be started after a failed prerequisite",
			);
		} finally {
			stub.cleanup();
		}
	});

	test("preflight probes the configured Modeler mirror", async () => {
		const stub = stubbedExecution();
		stub.options.env.C8CTL_MODELER_DOWNLOAD_URL =
			"https://mirror.example.test/modeler";
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			assert.match(out, /✗ Desktop Modeler downloads: .*mirror\.example\.test/);
		} finally {
			stub.cleanup();
		}
	});

	for (const [label, env, expectedVersion] of [
		["missing", { C8CTL_SETUP_STUB_GH_MISSING: "1" }, /not found/],
		["outdated", { C8CTL_SETUP_STUB_GH_VERSION: "2.94.0" }, /2\.94\.0/],
	] as const) {
		test(`skips skills when the GitHub CLI is ${label}`, async () => {
			const stub = stubbedExecution();
			const capture = join(stub.cwd, "gh-commands.jsonl");
			Object.assign(stub.options.env, env);
			stub.options.env.C8CTL_SETUP_STUB_GH_CAPTURE = capture;
			try {
				const result = await c8WithOptions(stub.options, "setup", "--yes");
				assert.strictEqual(result.status, 0, result.stderr + result.stdout);
				const out = stripVTControlCharacters(result.stdout + result.stderr);
				stepLine(out, "Install AI assistant skills", "SKIPPED");
				assert.match(out, expectedVersion);
				assert.match(out, /GitHub CLI to 2\.95\.0 or later/);
				assert.match(out, /c8ctl skills install/);
				assert.deepStrictEqual(
					readFileSync(capture, "utf8").trim().split(/\r?\n/),
					['["--version"]'],
					"the skills installer must not run with a missing or outdated CLI",
				);
			} finally {
				stub.cleanup();
			}
		});
	}

	test("failed-deploy recovery hints pin the default tenant over session state", async () => {
		const stub = stubbedExecution();
		stub.options.env.C8CTL_DATA_DIR = join(stub.home, "data");
		stub.options.env.C8CTL_SETUP_STUB_CLUSTER_DIES_BEFORE_DEPLOY = "1";
		try {
			const tenant = await c8WithOptions(
				stub.options,
				"use",
				"tenant",
				"remote-tenant",
			);
			assert.strictEqual(tenant.status, 0, tenant.stderr + tenant.stdout);

			const result = await c8WithOptions(stub.options, "setup", "--yes");
			const output = stripVTControlCharacters(result.stdout + result.stderr);
			assert.strictEqual(result.status, 1, output);
			assert.match(output, /Could not reach the local cluster/);
			const tenantPinAt = output.indexOf(
				'Use tenant: c8ctl use tenant "<default>"',
			);
			const deployHintAt = output.indexOf(
				"Then deploy the project with: c8ctl deploy",
			);
			assert.ok(tenantPinAt >= 0, output);
			assert.ok(deployHintAt > tenantPinAt, output);
			assert.doesNotMatch(output, /&&/);
		} finally {
			stub.cleanup();
		}
	});

	test("the deploy child keeps a customized local profile but pins its tenant", async () => {
		// A saved local profile with custom credentials and a remote tenant:
		// the deployment must keep the connection settings (the in-process
		// process start reads the same profile) while the tenant stays
		// pinned to the fresh cluster's <default>.
		const stub = stubbedExecution();
		const deployCapture = join(stub.cwd, "deploy-capture.json");
		stub.options.env.C8CTL_SETUP_STUB_DEPLOY_CAPTURE = deployCapture;
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-setup-profile-"));
		writeFileSync(
			join(dataDir, "profiles.json"),
			JSON.stringify({
				profiles: [
					{
						name: "local",
						baseUrl: "http://localhost:8080/v2",
						username: "marker-user",
						password: "marker-pass",
						defaultTenantId: "remote-tenant",
					},
				],
			}),
		);
		stub.options.env.C8CTL_DATA_DIR = dataDir;
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const captured: unknown = JSON.parse(
				readFileSync(deployCapture, "utf-8"),
			);
			assert.ok(isRecord(captured), "deploy capture is not an object");
			assert.strictEqual(
				captured.authorization,
				`Basic ${Buffer.from("marker-user:marker-pass").toString("base64")}`,
				"the deploy child did not use the saved local profile",
			);
			assert.ok(
				typeof captured.body === "string" &&
					captured.body.includes('"tenantId"\r\n\r\n<default>'),
				"the deploy child's tenant was not pinned to <default>",
			);
		} finally {
			stub.cleanup();
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("setup after `remove profile local` uses the built-in default without re-saving it", async () => {
		const stub = stubbedExecution();
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-setup-removed-"));
		stub.options.env.C8CTL_DATA_DIR = dataDir;
		try {
			const removed = await c8WithOptions(
				stub.options,
				"remove",
				"profile",
				"local",
			);
			assert.strictEqual(removed.status, 0, removed.stderr + removed.stdout);

			const result = await c8WithOptions(
				stub.options,
				"setup",
				"--yes",
				"--docs-mcp",
			);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			assert.strictEqual(result.status, 0, out);
			// The instance was created over the in-memory default connection.
			assert.match(
				out,
				/Watch it:\s+http:\/\/localhost:8080\/operate\/processes\/2251799813686751/,
			);
			stepLine(out, "Configure the cluster MCP server", "SKIPPED");
			assert.match(out, /The 'local' profile was removed\./);
			stepLine(out, "Configure the docs MCP server", "SUCCESS");
			// The --profile local follow-ups name recreating it first.
			const recreateAt = out.indexOf("recreate it first:");
			const inspectAt = out.indexOf("Inspect it:");
			assert.ok(recreateAt >= 0 && recreateAt < inspectAt, out);
			assert.match(out, /c8ctl add profile local --baseUrl=/);

			const stored: unknown = JSON.parse(
				readFileSync(join(dataDir, "profiles.json"), "utf-8"),
			);
			assert.ok(isRecord(stored) && Array.isArray(stored.profiles));
			assert.ok(
				!stored.profiles.some((p) => isRecord(p) && p.name === "local"),
				"setup re-saved the removed local profile",
			);
		} finally {
			stub.cleanup();
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("a cluster warning on stderr completes with [WARNING] and a zero exit code", async () => {
		const stub = stubbedExecution();
		stub.options.env.C8CTL_SETUP_STUB_CLUSTER_WARN = "1";
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Start the local cluster", "WARNING");
			// stderr passes through: the warning is not buffered away.
			assert.match(out, /Could not persist the durable cluster PID record/);
			assert.match(out, /Setup finished with warnings:/);
			assert.strictEqual(result.status, 0);
		} finally {
			stub.cleanup();
		}
	});

	test("routine passthrough stderr does not mark a successful step as a warning", async () => {
		const stub = stubbedExecution();
		stub.options.env.C8CTL_SETUP_STUB_CLUSTER_ROUTINE_STDERR = "1";
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Start the local cluster", "SUCCESS");
			const stdout = stripVTControlCharacters(result.stdout);
			const nextStepsAt = stdout.indexOf("What's next");
			assert.ok(nextStepsAt >= 0, stdout);
			assert.doesNotMatch(stdout.slice(nextStepsAt), /routine cluster stderr/);
		} finally {
			stub.cleanup();
		}
	});

	for (const quiet of [false, true]) {
		test(`a Modeler update warning prints as it happens, not replayed under the step${quiet ? " with --quiet" : ""}`, async () => {
			const stub = stubbedExecution();
			stub.options.env.C8CTL_SETUP_STUB_MODELER_WARN = "1";
			try {
				const result = await c8WithOptions(
					stub.options,
					"setup",
					"--yes",
					...(quiet ? ["--quiet"] : []),
				);
				assert.strictEqual(result.status, 0, result.stderr + result.stdout);
				const err = stripVTControlCharacters(result.stderr);
				stepLine(
					stripVTControlCharacters(result.stdout + result.stderr),
					"Install Desktop Modeler",
					"WARNING",
				);
				const warnings = err.match(/^.*Run `c8ctl modeler update`.*$/gm);
				assert.deepStrictEqual(warnings, [
					"⚠ Camunda Modeler 5.51.0 is installed, but 5.52.0 is available. Run `c8ctl modeler update` to update it.",
				]);
				assert.match(err, /Setup finished with warnings:/);
				assert.match(
					stripVTControlCharacters(result.stdout + result.stderr),
					/Next: c8ctl modeler update/,
				);
				// Routine child stderr is still replayed below the status line.
				assert.match(err, /^ {4}routine modeler stderr$/m);
			} finally {
				stub.cleanup();
			}
		});
	}

	test("a nonessential warning-prefixed Modeler stderr line marks the step and appears in follow-up", async () => {
		const stub = stubbedExecution();
		stub.options.env.C8CTL_SETUP_STUB_MODELER_ASSOC_WARN = "1";
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Install Desktop Modeler", "WARNING");
			assert.match(out, /Setup finished with warnings:/);
			assert.match(out, /^ {4}routine modeler stderr$/m);
			const stdout = stripVTControlCharacters(result.stdout);
			const nextStepsAt = stdout.indexOf("What's next");
			assert.ok(nextStepsAt >= 0, stdout);
			const nextSteps = stdout.slice(nextStepsAt);
			assert.match(
				nextSteps,
				/Install Desktop Modeler: Warning: Could not register Camunda Modeler with macOS Launch Services/,
			);
			assert.doesNotMatch(nextSteps, /routine modeler stderr/);
		} finally {
			stub.cleanup();
		}
	});

	test("a slow Modeler download warning prints before the step status", async () => {
		const stub = stubbedExecution();
		stub.options.env.C8CTL_SETUP_STUB_MODELER_SLOW_WARN = "1";
		try {
			const result = await runWithOrderedOutput(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 0, result.output);
			const out = stripVTControlCharacters(result.output);
			const warningIndex = out.indexOf(
				"⚠ Download is slower than expected: average speed",
			);
			const statusIndex = out.search(/Install Desktop Modeler \.+ \[WARNING\]/);
			assert.ok(
				warningIndex >= 0 && statusIndex > warningIndex,
				`expected the live download warning before the step status:\n${out}`,
			);
			stepLine(out, "Install Desktop Modeler", "WARNING");
			assert.match(out, /Setup finished with warnings:/);
			assert.match(out, /^ {4}routine modeler stderr$/m);
		} finally {
			stub.cleanup();
		}
	});

	test("steps without a supported harness are skipped with targeted next steps", async () => {
		const stub = stubbedExecution({ noHarness: true });
		try {
			const result = await c8WithOptions(
				stub.options,
				"setup",
				"--yes",
				"--docs-mcp",
			);
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Install AI assistant skills", "SKIPPED");
			stepLine(out, "Configure the cluster MCP server", "SKIPPED");
			stepLine(out, "Configure the docs MCP server", "SKIPPED");
			assert.match(
				out,
				/No supported AI coding harness detected\. Install Claude Code or GitHub Copilot CLI first\./,
			);
			assert.match(out, /Next: c8ctl skills install/);
			assert.doesNotMatch(out, /Cursor/);
			assert.match(out, /No supported MCP client detected\./);
			assert.match(out, /Next: c8ctl mcp install --profile local/);
			assert.match(out, /Next: c8ctl mcp install --docs/);
			stepLine(out, "Deploy and start the process", "WARNING");
			assert.match(
				out,
				/Setup finished with warnings: 1 warning, 4 completed, 3 skipped\./,
			);
			assert.match(out, /What's next/);
			assert.ok(
				!existsSync(join(stub.home, ".claude", ".claude.json")),
				"MCP configuration was written without a detected harness",
			);
		} finally {
			stub.cleanup();
		}
	});

	test("a rerun lists and reuses a running cluster instead of starting another", async () => {
		// A second start would fail the step: reuse must not spawn one.
		const stub = stubbedExecution({
			clusterUp: true,
			failStep: "start-cluster",
		});
		plantC8RunInstall(stub.c8runCache, "8.10");
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			assert.strictEqual(result.status, 0, out);
			assert.match(out, /Camunda 8 Run: 8\.10 downloaded/);
			assert.match(out, /Local cluster: running.*; setup reuses it/);
			assert.match(out, /Desktop Modeler: installed at .+; setup reuses it/);
			stepLine(out, "Start the local cluster", "REUSED");
			assert.match(out, /already running\./);
		} finally {
			stub.cleanup();
		}
	});

	test("a foreign listener answering UP on 9600 is not reused and nothing is deployed to 8080", async () => {
		const stub = stubbedExecution({ clusterUp: true });
		stub.options.env.C8CTL_SETUP_STUB_FOREIGN_8080 = "1";
		const capture = join(stub.home, "deploy-capture.json");
		stub.options.env.C8CTL_SETUP_STUB_DEPLOY_CAPTURE = capture;
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			assert.strictEqual(result.status, 1, out);
			stepLine(out, "Start the local cluster", "ERROR");
			assert.match(out, /localhost:8080 is not a Camunda cluster \(HTTP 404\)/);
			stepLine(out, "Deploy and start the process", "SKIPPED");
			assert.ok(!existsSync(capture), "a deployment reached port 8080");
		} finally {
			stub.cleanup();
		}
	});

	test("Ctrl+C during a step prints how to continue and ends by signal", {
		// kill("SIGINT") force-terminates a Windows child without running
		// its handler, so the signal path is only observable on POSIX.
		skip: process.platform === "win32",
	}, async () => {
		const stub = stubbedExecution({ holdModelerInstall: true });
		try {
			const result = await new Promise<{
				signal: NodeJS.Signals | null;
				output: string;
			}>((resolveRun, rejectRun) => {
				const child = spawn(
					process.execPath,
					[
						"--experimental-strip-types",
						...stub.options.nodeArgs,
						CLI,
						"setup",
						"--yes",
					],
					{
						cwd: stub.cwd,
						env: {
							...stub.options.env,
							C8CTL_DATA_DIR: join(stub.home, "data"),
						},
					},
				);
				let output = "";
				let interrupted = false;
				const onData = (chunk: Buffer) => {
					output += chunk.toString();
					if (!interrupted && output.includes("Install Desktop Modeler")) {
						interrupted = true;
						child.kill("SIGINT");
					}
				};
				child.stdout.on("data", onData);
				child.stderr.on("data", onData);
				child.on("error", rejectRun);
				child.on("close", (_code, signal) => resolveRun({ signal, output }));
			});
			assert.strictEqual(result.signal, "SIGINT", result.output);
			assert.match(result.output, /Setup was interrupted\./);
			assert.match(result.output, /re-run c8ctl setup to continue/);
			assert.match(
				result.output,
				/retry the interrupted step \(Install Desktop Modeler\): c8ctl modeler install/,
			);
		} finally {
			stub.cleanup();
		}
	});

	test("a Modeler the installer downloaded reports [SUCCESS], even when the pre-prompt probe saw a removal target", async () => {
		const stub = stubbedExecution();
		// A dangling launcher after a partial removal: the uninstall probe
		// still reports a removal target, but the installer downloads and
		// installs instead of skipping — the installer's outcome decides.
		stub.options.env.C8CTL_SETUP_STUB_MODELER_FRESH_INSTALL = "1";
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Install Desktop Modeler", "SUCCESS");
		} finally {
			stub.cleanup();
		}
	});

	test("a running cluster that needs recovery is not promised as reused, and the step fails with the recovery guidance", async () => {
		const stub = stubbedExecution();
		// The shared health endpoint answers UP while `cluster status`
		// reports a failed startup with surviving processes.
		stub.options.env.C8CTL_SETUP_STUB_CLUSTER = "up";
		stub.options.env.C8CTL_SETUP_STUB_CLUSTER_RECOVERY = "1";
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 1, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			assert.match(out, /Local cluster: running, but needs attention:/);
			assert.doesNotMatch(out, /Local cluster:.*setup reuses it/);
			stepLine(out, "Start the local cluster", "ERROR");
			assert.match(out, /Run c8ctl cluster stop before retrying\./);
		} finally {
			stub.cleanup();
		}
	});

	test("a failed step reports [ERROR] with its buffered output, skips dependents, and the rest still runs", async () => {
		const stub = stubbedExecution({ failStep: "start-cluster" });
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 1, result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Start the local cluster", "ERROR");
			assert.match(out, /c8ctl cluster start failed \(exit code 1\)\./);
			// The failed step's buffered output is flushed as diagnostics…
			assert.match(out, /stubbed cluster failure diagnostics/);
			assert.match(out, /Downloading Camunda 8\.10 for darwin\.\.\./);
			// …but the percentage spam is filtered even then.
			assert.doesNotMatch(out, /\/\/>/);
			// Dependents are skipped with the unmet step named.
			stepLine(out, "Deploy and start the process", "SKIPPED");
			stepLine(out, "Configure the cluster MCP server", "SKIPPED");
			assert.match(out, /needs: Start the local cluster/);
			// The failed step names the command that retries it alone.
			assert.match(out, /Retry: c8ctl cluster start/);
			// Unrelated steps still ran.
			stepLine(out, "Install Desktop Modeler", "REUSED");
			stepLine(out, "Create the blueprint project", "SUCCESS");
			stepLine(out, "Install AI assistant skills", "SUCCESS");
			assert.match(out, /Setup finished with 1 failed step/);
			// The project exists but was never deployed.
			assert.ok(
				existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
			);
		} finally {
			stub.cleanup();
		}
	});

	test("--quiet hides step chatter but a failed step still shows its diagnostics", async () => {
		const stub = stubbedExecution({ failStep: "start-cluster" });
		try {
			const result = await c8WithOptions(
				stub.options,
				"setup",
				"--yes",
				"--quiet",
			);
			assert.strictEqual(result.status, 1, result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Start the local cluster", "ERROR");
			// The failed step's buffered output is essential on failure.
			assert.match(out, /stubbed cluster failure diagnostics/);
			assert.match(out, /Downloading Camunda 8\.10/);
			assert.doesNotMatch(out, /\/\/>/);
			// Successful steps stay collapsed: no title announcement lines.
			assert.doesNotMatch(out, /^ {2}Install Desktop Modeler$/m);
		} finally {
			stub.cleanup();
		}
	});

	test("shows throttled cluster download progress in piped --yes output", async () => {
		const stub = stubbedExecution({ progress: true });
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const output = stripVTControlCharacters(result.stdout + result.stderr);
			assert.match(output, /Downloading Camunda 8\.10 for darwin\.\.\./);
			assert.match(output, /Downloaded Camunda 8\.10 for darwin/);
			assert.doesNotMatch(output, /43%/);
			assert.ok(!output.includes("\x1eC8CTL_PROGRESS_V1"));
		} finally {
			stub.cleanup();
		}
	});

	test("--quiet suppresses child setup progress events", async () => {
		const stub = stubbedExecution({ progress: true });
		try {
			const result = await c8WithOptions(
				stub.options,
				"setup",
				"--yes",
				"--quiet",
			);
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const output = stripVTControlCharacters(result.stdout + result.stderr);
			assert.doesNotMatch(output, /Downloading Camunda 8\.10 for darwin/);
			assert.doesNotMatch(output, /Downloaded Camunda 8\.10 for darwin/);
			assert.ok(!output.includes("\x1eC8CTL_PROGRESS_V1"));
		} finally {
			stub.cleanup();
		}
	});

	test("JSON setup preview keeps progress events out of the payload", async () => {
		const stub = stubbedExecution({ progress: true });
		try {
			const result = await c8WithOptions(stub.options, "setup", "--json");
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			assert.strictEqual(result.stderr, "");
			const payload = JSON.parse(result.stdout);
			assert.strictEqual(payload.preview, true);
			assert.ok(!result.stdout.includes("\x1eC8CTL_PROGRESS_V1"));
		} finally {
			stub.cleanup();
		}
	});

	describe("step spinner on terminal stdout", () => {
		const BRAILLE_FRAME = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

		/**
		 * Run `setup --yes` with stdout simulated as a terminal — the
		 * spinner branch only runs when stdout is a TTY.
		 */
		const runOnTty = (
			stub: ReturnType<typeof stubbedExecution>,
			{
				columns,
				extraArgs = [],
			}: { columns?: number; extraArgs?: string[] } = {},
		) =>
			c8WithOptions(
				{
					...stub.options,
					nodeArgs: [...(stub.options.nodeArgs ?? []), "--import", FAKE_TTY],
					env: {
						...stub.options.env,
						C8CTL_FAKE_TTY_STDOUT: "true",
						...(columns !== undefined
							? { C8CTL_FAKE_TTY_COLUMNS: String(columns) }
							: {}),
					},
				},
				"setup",
				"--yes",
				...extraArgs,
			);

		const runInteractiveOnTty = (
			stub: ReturnType<typeof stubbedExecution>,
			{ columns }: { columns?: number } = {},
		) =>
			runInteractive([{ waitFor: "Docs MCP server", keys: "\t\r" }], {
				nodeArgs: stub.options.nodeArgs,
				env: {
					...stub.options.env,
					C8CTL_FAKE_TTY_STDOUT: "true",
					...(columns !== undefined
						? { C8CTL_FAKE_TTY_COLUMNS: String(columns) }
						: {}),
				},
				cwd: stub.cwd,
			});

		/**
		 * Every line's final state (after its last carriage return) must
		 * be free of spinner frames: a completed step never leaves the
		 * activity indicator behind.
		 */
		const assertNoLeftoverFrames = (stdout: string) => {
			for (const line of stdout.split("\n")) {
				const finalSegment = line.split("\r").pop() ?? "";
				assert.doesNotMatch(
					finalSegment,
					BRAILLE_FRAME,
					`spinner frame left on a finished line: ${JSON.stringify(line)}`,
				);
			}
		};

		test("every step spins on its open title line, then completes it", async () => {
			const stub = stubbedExecution();
			try {
				const result = await runOnTty(stub);
				assert.strictEqual(result.status, 0, result.stderr + result.stdout);
				// The first frame lands with the step — no waiting for a tick.
				assert.ok(
					result.stdout.includes("\r  Check prerequisites ⠋"),
					"no spinner frame on the prerequisites line",
				);
				assert.ok(
					result.stdout.includes("\r  Start the local cluster ⠋"),
					"no spinner frame on the cluster line",
				);
				const out = stripVTControlCharacters(result.stdout + result.stderr);
				stepLine(out, "Check prerequisites", "SUCCESS");
				stepLine(out, "Deploy and start the process", "WARNING");
				assertNoLeftoverFrames(result.stdout);
			} finally {
				stub.cleanup();
			}
		});

		test("throttles activity heartbeats and stops after completion", async () => {
			const stub = stubbedExecution({
				progress: true,
				progressActivity: "success",
			});
			try {
				const result = await runInteractiveOnTty(stub);
				assert.strictEqual(result.status, 0, result.stderr + result.stdout);
				const output = stripVTControlCharacters(result.stdout);
				const heartbeatUpdates =
					output.match(
						/Waiting for Camunda 8 Run to become healthy\.\.\. \| [1-9]\d*s elapsed/g,
					) ?? [];
				assert.ok(
					heartbeatUpdates.length >= 1,
					"long-running activity did not report an elapsed-time heartbeat",
				);
				assert.ok(
					heartbeatUpdates.length <= 4,
					"activity updates were not throttled to the terminal interval",
				);
				const finishedIndex = output.indexOf(
					"Finished Waiting for Camunda 8 Run to become healthy",
				);
				assert.ok(finishedIndex >= 0, "activity did not report completion");
				assert.doesNotMatch(
					output.slice(finishedIndex),
					/Waiting for Camunda 8 Run to become healthy\.\.\. \| [1-9]\d*s elapsed/,
					"activity kept rendering heartbeats after completion",
				);
				assert.strictEqual(
					(
						output.match(
							/Finished Waiting for Camunda 8 Run to become healthy/g,
						) ?? []
					).length,
					1,
					"completed activity should not keep rendering heartbeats",
				);
			} finally {
				stub.cleanup();
			}
		});

		test("keeps download metrics visible on a narrow terminal", async () => {
			const stub = stubbedExecution({ progress: true });
			try {
				const result = await runInteractiveOnTty(stub, { columns: 40 });
				assert.strictEqual(result.status, 0, result.stdout + result.stderr);
				assert.ok(
					result.stdout.includes("\r\x1b[K  43% 43/100MB 10MB/s ETA6s"),
					JSON.stringify(result.stdout),
				);
			} finally {
				stub.cleanup();
			}
		});

		test("stops activity heartbeats after a failed child", async () => {
			const stub = stubbedExecution({
				progress: true,
				progressActivity: "failure",
				holdModelerInstall: true,
			});
			try {
				const result = await runInteractiveOnTty(stub);
				assert.strictEqual(result.status, 1, result.stdout + result.stderr);
				const output = stripVTControlCharacters(result.stdout);
				assert.match(
					output,
					/Waiting for Camunda 8 Run to become healthy\.\.\. \| [1-9]\d*s elapsed/,
				);
				const errorIndex = output.indexOf("[ERROR]");
				assert.ok(
					errorIndex >= 0,
					"failed cluster step did not report [ERROR]",
				);
				assert.doesNotMatch(
					output.slice(errorIndex),
					/Waiting for Camunda 8 Run to become healthy\.\.\. \| \d+s elapsed/,
					"failed activity kept rendering heartbeats after its step closed",
				);
			} finally {
				stub.cleanup();
			}
		});

		test("essential output closes the spinning line and erases the frame", async () => {
			const stub = stubbedExecution();
			stub.options.env.C8CTL_SETUP_STUB_CLUSTER_WARN = "1";
			try {
				const result = await runOnTty(stub);
				assert.strictEqual(result.status, 0, result.stderr + result.stdout);
				// The passthrough warning closes the title line first: the
				// rewrite erases to end of line so the frame can't linger.
				assert.ok(
					result.stdout.includes("\r  Start the local cluster\x1b[K\n"),
					"title line closed without erasing the spinner frame",
				);
				const out = stripVTControlCharacters(result.stdout + result.stderr);
				stepLine(out, "Start the local cluster", "WARNING");
				assert.match(out, /Could not persist the durable cluster PID record/);
				assertNoLeftoverFrames(result.stdout);
			} finally {
				stub.cleanup();
			}
		});

		test("essential mid-step output reopens the spinning title below it", async () => {
			const stub = stubbedExecution();
			try {
				const result = await runOnTty(stub);
				assert.strictEqual(result.status, 0, result.stderr + result.stdout);
				// The skills step prints one essential line per harness, then
				// downloads; the spinning title reopens below the printed
				// line and the step still completes on its own line.
				const messageAt = result.stdout.indexOf("Checking Camunda skills");
				assert.ok(messageAt !== -1, "skills install message missing");
				const reopened = result.stdout.indexOf(
					"\r  Install AI assistant skills ⠋",
					messageAt,
				);
				assert.ok(
					reopened > messageAt,
					"the title line did not reopen below the essential output",
				);
				const out = stripVTControlCharacters(result.stdout + result.stderr);
				stepLine(out, "Install AI assistant skills", "SUCCESS");
				assertNoLeftoverFrames(result.stdout);
			} finally {
				stub.cleanup();
			}
		});

		test("a failed deploy buffers the child diagnostics until the step closes", async () => {
			// The deploy runs as a `c8ctl deploy` child whose diagnostics are
			// buffered and printed after the step's status line, so no spinner
			// frame can be stranded among them on a shared terminal. (The
			// previous count-based assertion encoded "the in-process deploy
			// fails before the spinner's first tick"; a child process
			// legitimately outlives one tick on slow runners, so the count is
			// timing-dependent. The diagnostics' position relative to the
			// spinner is not observable across the separately captured streams,
			// so the stranded-frame guard carries the invariant.)
			const stub = stubbedExecution({ failStep: "deploy-blueprint" });
			try {
				const result = await runOnTty(stub);
				assert.strictEqual(result.status, 1, result.stdout);
				const out = stripVTControlCharacters(result.stdout + result.stderr);
				stepLine(out, "Deploy and start the process", "ERROR");
				assert.match(out, /stubbed invalid deployment/);
				assertNoLeftoverFrames(result.stdout);
			} finally {
				stub.cleanup();
			}
		});

		test("a failed step stops the spinner and reports [ERROR] cleanly", async () => {
			const stub = stubbedExecution({ failStep: "start-cluster" });
			try {
				const result = await runOnTty(stub);
				assert.strictEqual(result.status, 1, result.stdout);
				const out = stripVTControlCharacters(result.stdout + result.stderr);
				stepLine(out, "Start the local cluster", "ERROR");
				assert.match(out, /stubbed cluster failure diagnostics/);
				assertNoLeftoverFrames(result.stdout);
			} finally {
				stub.cleanup();
			}
		});

		test("narrow terminals and --quiet suppress the animation", async () => {
			const narrow = stubbedExecution();
			try {
				const result = await runOnTty(narrow, { columns: 10 });
				assert.strictEqual(result.status, 0, result.stderr + result.stdout);
				assert.doesNotMatch(result.stdout, BRAILLE_FRAME);
				const out = stripVTControlCharacters(result.stdout + result.stderr);
				stepLine(out, "Check prerequisites", "SUCCESS");
			} finally {
				narrow.cleanup();
			}

			const quiet = stubbedExecution();
			try {
				const result = await runOnTty(quiet, { extraArgs: ["--quiet"] });
				assert.strictEqual(result.status, 0, result.stderr + result.stdout);
				assert.doesNotMatch(result.stdout, BRAILLE_FRAME);
				// No open title lines: quiet prints only the essential
				// completed status lines.
				assert.doesNotMatch(result.stdout, /^ {2}Check prerequisites$/m);
			} finally {
				quiet.cleanup();
			}
		});
	});

	test("--yes --docs-mcp also configures the docs MCP server", async () => {
		const stub = stubbedExecution();
		try {
			const result = await c8WithOptions(
				stub.options,
				"setup",
				"--yes",
				"--docs-mcp",
			);
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Configure the docs MCP server", "SUCCESS");
			// The sign-in browser window is announced before the first step runs.
			assert.match(
				out,
				/the docs MCP server needs you to sign in — your AI assistant will open a browser window/,
			);
			assert.match(out, /asks you to sign in in a browser on first use/);
			const mcpConfig: unknown = JSON.parse(
				readFileSync(join(stub.home, ".claude", ".claude.json"), "utf-8"),
			);
			assert.ok(
				isRecord(mcpConfig) &&
					isRecord(mcpConfig.mcpServers) &&
					isRecord(mcpConfig.mcpServers["camunda-docs"]),
				"docs MCP server was not written",
			);
		} finally {
			stub.cleanup();
		}
	});

	test("--docs-mcp plans the docs step non-interactively", async () => {
		const result = await c8("setup", "--docs-mcp");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		const payload = JSON.parse(result.stdout);
		const docsStep = payload.steps.find(
			(s: { title: string }) => s.title === "Configure the docs MCP server",
		);
		assert.strictEqual(docsStep.status, "planned");
	});

	test("passes the probed Homebrew Modeler target to delegated removal", async () => {
		const stub = stubbedExecution();
		try {
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "homebrew";
			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			assert.strictEqual(removal.status, 0, removal.stderr + removal.stdout);
			assert.match(removal.stdout, /Removed Camunda Modeler with Homebrew/);
		} finally {
			stub.cleanup();
		}
	});
});
