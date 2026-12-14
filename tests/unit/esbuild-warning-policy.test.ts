import assert from "node:assert";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import type { Plugin } from "esbuild";
import {
	buildWithNoWarnings,
	isTypedEnvSideEffectsWarning,
} from "../../scripts/esbuild-build.ts";

describe("esbuild warning policy", () => {
	test("fails when esbuild emits a warning", async () => {
		const warningPlugin: Plugin = {
			name: "test-warning",
			setup(build) {
				build.onStart(() => ({
					warnings: [{ text: "intentional test warning" }],
				}));
			},
		};

		await assert.rejects(
			() =>
				buildWithNoWarnings(
					{
						stdin: {
							contents: "export const value = 1;",
							resolveDir: process.cwd(),
						},
						bundle: true,
						write: false,
						logLevel: "silent",
						plugins: [warningPlugin],
					},
					"test build",
				),
			/test build emitted 1 esbuild warning/,
		);
	});

	test("fails when a log override suppresses a package warning", async () => {
		await assert.rejects(
			() =>
				buildWithNoWarnings(
					{
						stdin: {
							contents: 'import "typed-env";',
							resolveDir: process.cwd(),
							sourcefile: "warning-test.js",
						},
						bundle: true,
						write: false,
						logLevel: "silent",
						logOverride: { "package.json": "silent" },
					},
					"test build",
				),
			/test build emitted 1 esbuild warning/,
		);
	});

	test("allows only the typed-env sideEffects package warning", async () => {
		const typedEnvWarningText =
			'The value for "sideEffects" must be a boolean or an array';
		const warningPlugin: Plugin = {
			name: "test-package-warnings",
			setup(build) {
				build.onStart(() => ({
					warnings: [
						{
							text: typedEnvWarningText,
							location: { file: "node_modules/typed-env/package.json" },
						},
						{
							text: typedEnvWarningText,
							location: { file: "node_modules/other/package.json" },
						},
						{
							text: "unrelated package diagnostic",
							location: { file: "node_modules/typed-env/package.json" },
						},
					],
				}));
			},
		};

		const workingDirectory = process.cwd();
		const packageJsonPath = resolve(
			workingDirectory,
			"node_modules",
			"typed-env",
			"package.json",
		);

		await assert.rejects(
			() =>
				buildWithNoWarnings(
					{
						stdin: {
							contents: "export const value = 1;",
							resolveDir: process.cwd(),
						},
						bundle: true,
						write: false,
						logLevel: "silent",
						plugins: [warningPlugin],
					},
					"test build",
					(warning) =>
						isTypedEnvSideEffectsWarning({
							warning,
							packageJsonPath,
							workingDirectory,
						}),
				),
			/test build emitted 2 esbuild warning/,
		);
	});

	test("returns successful builds without warnings", async () => {
		const result = await buildWithNoWarnings(
			{
				stdin: {
					contents: "export const value = 1;",
					resolveDir: process.cwd(),
				},
				bundle: true,
				write: false,
				logLevel: "silent",
			},
			"test build",
		);

		assert.strictEqual(result.warnings.length, 0);
	});
});
