/**
 * Extension help, JSON help and `<ext> catalog` must not print the password
 * or query token of the extension's base URL.
 */
import assert from "node:assert";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { c8WithOptions } from "../utils/cli.ts";

const AUDIENCE = resolve(
	import.meta.dirname,
	"../fixtures/extensions/audience.yaml",
);
const PASSWORD = "pw-dummy-secret";
const TOKEN = "tok-dummy-secret";

describe("extension help redacts the base URL", () => {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-help-ext-redact-"));
	const dataDir = join(dir, "data");

	async function run(...args: string[]) {
		const result = await c8WithOptions(
			{ env: { C8CTL_DATA_DIR: dataDir }, cwd: dir },
			...args,
		);
		assert.strictEqual(
			result.status,
			0,
			`c8ctl ${args.join(" ")} failed: ${result.stdout}${result.stderr}`,
		);
		return `${result.stdout}${result.stderr}`;
	}

	before(async () => {
		await run(
			"extension",
			"add",
			"ops",
			"--spec",
			AUDIENCE,
			"--base-url",
			`http://qa:${PASSWORD}@localhost:18080/api?access_token=${TOKEN}`,
		);
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	for (const args of [
		["ops", "--help"],
		["help", "ops"],
		["ops", "--help", "--json"],
		["help", "ops", "--json"],
		["ops", "catalog"],
		["extension", "list"],
		["extension", "list", "--json"],
	]) {
		test(`c8ctl ${args.join(" ")} prints no credentials`, async () => {
			const out = await run(...args);
			assert.ok(!out.includes(PASSWORD), out);
			assert.ok(!out.includes(TOKEN), out);
			assert.match(out, /localhost:18080\/api/);
		});
	}

	test("help shows the same redacted form as extension list", async () => {
		const out = await run("ops", "--help");
		assert.match(
			out,
			/API: http:\/\/\*\*\*@localhost:18080\/api\?access_token=\*\*\*/,
		);
	});
});

describe("extension help redacts a relative base URL", () => {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-help-ext-rel-"));
	const dataDir = join(dir, "data");
	const env = { env: { C8CTL_DATA_DIR: dataDir }, cwd: dir };
	after(() => rmSync(dir, { recursive: true, force: true }));

	test("a relative base URL with a secret parameter is masked", async () => {
		const add = await c8WithOptions(
			env,
			"extension",
			"add",
			"rel",
			"--spec",
			AUDIENCE,
			"--base-url",
			"http://localhost:18080/api",
		);
		assert.strictEqual(add.status, 0, `${add.stdout}${add.stderr}`);
		// A profile-relative extension needs a spec served by the profile's
		// host; store one directly by turning the manifest into the relative
		// shape `extension add` writes for it.
		const extDir = join(dataDir, "extensions", "rel");
		const generation = readdirSync(extDir).find((name) =>
			name.startsWith("g-"),
		);
		assert.ok(generation, "extension generation directory missing");
		const manifestPath = join(extDir, generation, "extension.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		manifest.source = "relative";
		manifest.baseUrl = `/api?access_token=${TOKEN}`;
		writeFileSync(manifestPath, JSON.stringify(manifest));

		const help = await c8WithOptions(env, "rel", "--help");
		assert.strictEqual(help.status, 0, `${help.stdout}${help.stderr}`);
		const out = `${help.stdout}${help.stderr}`;
		assert.ok(!out.includes(TOKEN), out);
		assert.match(
			out,
			/API: \/api\?access_token=\*\*\* on the selected profile's host\./,
		);
	});
});
