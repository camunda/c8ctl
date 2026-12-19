/**
 * `help <extension>` and `<extension> --help` must agree on the help topic
 * and the output format whatever order the flags come in, and `--json` must
 * win over `--output=text` (https://github.com/camunda/c8ctl/issues/1531).
 *
 * Kept apart from extensions.test.ts so that file stays within the per-file
 * test timeout.
 */

import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { c8WithOptions } from "../utils/cli.ts";

const AUDIENCE = resolve(
	import.meta.dirname,
	"../fixtures/extensions/audience.yaml",
);

describe("help <extension>: flag order and output precedence", () => {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-help-ext-"));
	let dataDir = "";

	beforeEach(() => {
		dataDir = mkdtempSync(join(dir, "data-"));
	});

	after(() => rmSync(dir, { recursive: true, force: true }));

	async function ok(...args: string[]) {
		const result = await c8WithOptions(
			{ env: { C8CTL_DATA_DIR: dataDir }, cwd: dir },
			...args,
		);
		assert.strictEqual(
			result.status,
			0,
			`c8ctl ${args.join(" ")} failed: ${result.stdout}${result.stderr}`,
		);
		return result;
	}

	test("'help' picks the same topic when extension flags come before it", async () => {
		await ok("extension", "add", "ops", "--spec", AUDIENCE);
		const viaFlag = (await ok("ops", "--help", "--operator")).stdout;
		assert.match(viaFlag, /run cancel/);
		for (const args of [["help", "--operator", "ops"]]) {
			assert.strictEqual((await ok(...args)).stdout, viaFlag, args.join(" "));
		}
		const viaFlagJson = (
			await ok("ops", "--help", "--json", "--fields", "--operator")
		).stdout;
		for (const args of [
			["help", "--fields", "--operator", "--json", "ops"],
			["--json", "help", "--operator", "ops", "--fields"],
		]) {
			assert.strictEqual(
				(await ok(...args)).stdout,
				viaFlagJson,
				args.join(" "),
			);
		}
	});

	// `--output` is a flag of `help` only; `<extension> --help` takes
	// `--json`. So each case compares with the `--json` form or the
	// plain text form, and `--json` wins over `--output=text`.
	test("'help <extension>' resolves --json and --output like '<extension> --help'", async () => {
		await ok("extension", "add", "ops", "--spec", AUDIENCE);
		const cases: Array<[string[], "json" | "text"]> = [
			[["--json", "--output=text"], "json"],
			[["--output=text", "--json"], "json"],
			[["--output=json"], "json"],
			[["--output=text"], "text"],
		];
		for (const [flags, expected] of cases) {
			for (const words of [[], ["run", "cancel"]]) {
				const viaFlag = (
					await ok(
						"ops",
						...words,
						"--help",
						"--operator",
						...(expected === "json" ? ["--json"] : []),
					)
				).stdout;
				const viaHelp = (
					await ok("help", "ops", ...words, "--operator", ...flags)
				).stdout;
				const viaHelpFirst = (
					await ok("help", ...flags, "ops", ...words, "--operator")
				).stdout;
				const label = [...words, ...flags].join(" ");
				assert.strictEqual(viaHelp, viaFlag, label);
				assert.strictEqual(viaHelpFirst, viaFlag, label);
				if (expected === "json") JSON.parse(viaHelp);
				else assert.throws(() => JSON.parse(viaHelp), label);
			}
		}
	});
});
