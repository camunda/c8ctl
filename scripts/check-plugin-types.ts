/**
 * Packed-surface check for plugin authors (#1587).
 *
 * Plugins type-check their SDK calls against `@camunda8/cli`: `c8ctl.createClient()`
 * is typed (in `dist/core/runtime.d.ts`) as the `CamundaClient` of the SDK this
 * c8ctl pins. This script proves that holds for a real consumer of the published
 * package, not just for the repo source:
 *
 * 1. `npm pack` the built c8ctl (run `npm run build:dist` first) and install the
 *    tarball, `typescript` and `@types/node` into a temporary consumer project;
 * 2. scaffold a TypeScript and a JavaScript plugin there with the packed c8ctl's
 *    own `init plugin` and type-check both with their tsconfig;
 * 3. type-check fixtures (`tests/fixtures/plugin-types/`): a correct SDK call must
 *    compile, and the same call without its required consistency argument must
 *    fail with TS2554, from TypeScript and from `// @ts-check` JavaScript alike.
 *    An untyped (`any`) or unresolvable `createClient()` return type fails here.
 *
 * Needs network access for the npm install. Exit code 0 = surface is sound.
 */

import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const FIXTURES = join(ROOT, "tests", "fixtures", "plugin-types");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

function run(
	cmd: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
) {
	const result = spawnSync(cmd, args, {
		cwd,
		env,
		encoding: "utf-8",
		shell: process.platform === "win32" && cmd === npmCmd,
	});
	return {
		status: result.status,
		output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
	};
}

function must(
	label: string,
	cmd: string,
	args: string[],
	cwd: string,
	env?: NodeJS.ProcessEnv,
): string {
	const { status, output } = run(cmd, args, cwd, env);
	if (status !== 0) {
		console.error(`✗ ${label} failed (exit ${status}):\n${output}`);
		process.exit(1);
	}
	console.log(`✓ ${label}`);
	return output;
}

if (!existsSync(join(ROOT, "dist", "core", "runtime.d.ts"))) {
	console.error(
		"✗ dist/core/runtime.d.ts is missing — run `npm run build:dist` first",
	);
	process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "c8ctl-plugin-types-"));
const keep = process.env.C8CTL_KEEP_PLUGIN_TYPES_DIR === "1";
try {
	// 1. Pack and install into a throwaway consumer
	must(
		"npm pack",
		npmCmd,
		["pack", "--ignore-scripts", "--pack-destination", work],
		ROOT,
	);
	const tarball = readdirSync(work).find((f) => f.endsWith(".tgz"));
	if (!tarball) {
		console.error("✗ npm pack produced no tarball");
		process.exit(1);
	}

	const consumer = join(work, "consumer");
	mkdirSync(consumer);
	writeFileSync(
		join(consumer, "package.json"),
		JSON.stringify(
			{ name: "plugin-types-consumer", private: true, type: "module" },
			null,
			2,
		),
	);
	const tsVersion: unknown = JSON.parse(
		readFileSync(
			join(ROOT, "node_modules", "typescript", "package.json"),
			"utf-8",
		),
	).version;
	must(
		"install packed c8ctl into consumer",
		npmCmd,
		[
			"install",
			"--no-audit",
			"--no-fund",
			"--ignore-scripts",
			join(work, tarball),
			`typescript@${typeof tsVersion === "string" ? tsVersion : "5"}`,
			"@types/node@22",
		],
		consumer,
	);

	const tsc = join(consumer, "node_modules", "typescript", "bin", "tsc");
	const cli = join(
		consumer,
		"node_modules",
		"@camunda8",
		"cli",
		"dist",
		"index.js",
	);
	const env = { ...process.env, C8CTL_DATA_DIR: join(work, "data") };

	// 2. Scaffold both templates with the packed CLI and type-check them.
	// The scaffolds live inside the consumer, so `@camunda8/cli` resolves to the
	// packed tarball from the consumer's node_modules.
	for (const [name, extra] of [
		["ts-scaffold", []],
		["js-scaffold", ["--js"]],
	] as const) {
		must(
			`init plugin ${name} ${extra.join(" ")}`.trim(),
			process.execPath,
			[cli, "init", "plugin", name, ...extra],
			consumer,
			env,
		);
		must(
			`typecheck c8ctl-plugin-${name}`,
			process.execPath,
			[tsc, "--noEmit", "-p", join(consumer, `c8ctl-plugin-${name}`)],
			consumer,
		);
	}

	// 3. Fixtures: the correct call compiles, the wrong call fails with TS2554
	const fixtureDir = join(consumer, "fixtures");
	mkdirSync(fixtureDir);
	for (const f of ["good.ts", "bad.ts", "bad.mjs"]) {
		copyFileSync(join(FIXTURES, f), join(fixtureDir, f));
	}
	// One tsconfig per fixture: tsc refuses file arguments next to a tsconfig
	const tscArgs = (file: string) => {
		const config = join(fixtureDir, `tsconfig.${file}.json`);
		writeFileSync(
			config,
			JSON.stringify({
				compilerOptions: {
					target: "ES2022",
					module: "NodeNext",
					moduleResolution: "NodeNext",
					strict: true,
					skipLibCheck: true,
					allowJs: true,
					checkJs: true,
					noEmit: true,
					types: ["node"],
				},
				files: [file],
			}),
		);
		return [tsc, "-p", config];
	};

	must(
		"correct SDK call compiles",
		process.execPath,
		tscArgs("good.ts"),
		consumer,
	);

	let failed = false;
	for (const f of ["bad.ts", "bad.mjs"]) {
		const { status, output } = run(process.execPath, tscArgs(f), consumer);
		const lines = output.split("\n").filter((l) => /error TS\d+/.test(l));
		const onlyTs2554 =
			lines.length > 0 && lines.every((l) => l.includes("error TS2554"));
		if (status !== 0 && onlyTs2554) {
			console.log(`✓ missing consistency argument fails with TS2554 (${f})`);
		} else {
			failed = true;
			console.error(
				`✗ ${f}: expected only TS2554 errors, got exit ${status}:\n${output || "(no errors — createClient() is not typed?)"}`,
			);
		}
	}
	if (failed) process.exit(1);
	console.log("Packed plugin type surface is sound.");
} finally {
	if (keep) console.log(`Kept ${work}`);
	else rmSync(work, { recursive: true, force: true });
}
