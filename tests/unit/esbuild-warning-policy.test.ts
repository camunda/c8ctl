import assert from "node:assert";
import { describe, test } from "node:test";
import type { Plugin } from "esbuild";
import { buildWithNoWarnings } from "../../scripts/esbuild-build.ts";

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
