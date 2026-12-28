/**
 * The hint for a flag placed before the command prints no command-line token
 * except the name of the first misplaced flag, and that only when it is a
 * declared flag. No value (separate, `=`-joined or attached to a short
 * option) and no other token reaches text or JSON output.
 */
import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { c8WithOptions } from "../utils/cli.ts";

// c8() seeds JSON output; hints default to text here, --json opts into JSON.
const TEXT_DATA_DIR = mkdtempSync(join(tmpdir(), "c8ctl-hint-text-"));
writeFileSync(
	join(TEXT_DATA_DIR, "session.json"),
	JSON.stringify({ outputMode: "text" }),
);

const CANARY = "CANARYpw1440";
const URL_WITH_CREDS = `https://alice:${CANARY}@example.com/x?a=b&token=${CANARY}`;

type PluginFlags = Record<
	string,
	Record<string, { type: string; short?: string }>
>;

async function hint(...args: string[]): Promise<string> {
	const r = await c8WithOptions(
		{ env: { C8CTL_DATA_DIR: TEXT_DATA_DIR } },
		...args,
	);
	assert.notStrictEqual(r.status, 0);
	return r.stdout + r.stderr;
}

async function describeHint(
	argv: string[],
	pluginFlags: PluginFlags = {},
): Promise<string> {
	const { describeMisplacedFlags, splitGlobals } = await import(
		"../../src/framework/argv-parser.ts"
	);
	const { misplaced } = splitGlobals(argv);
	assert.ok(misplaced.length > 0, `no misplaced flag in ${argv.join(" ")}`);
	return describeMisplacedFlags({ argv, misplaced, pluginFlags });
}

function assertNoLeak(out: string, ...extra: string[]): void {
	for (const leak of [CANARY, "alice", "example.com", ...extra]) {
		assert.ok(!out.includes(leak), `leaked ${leak}: ${out}`);
	}
}

const SUBPROCESS_FORMS: string[][] = [
	["--from", URL_WITH_CREDS, "load", "plugin"],
	[`--from=${URL_WITH_CREDS}`, "load", "plugin"],
	["--baseUrl", URL_WITH_CREDS, "add", "profile", "x"],
	["--baseUrl", `user_name:${CANARY} pass@127.0.0.1:9`, "add", "profile", "x"],
	["--clientSecret", CANARY, "add", "profile", "x"],
	[`--clientSecret=${CANARY}`, "add", "profile", "x"],
	["--header", `Authorization: Bearer ${CANARY}`, "add", "profile", "x"],
	["--password", `--${CANARY}`, "add", "profile", "x"],
	["--password", `-${CANARY}`, "add", "profile", "x"],
	[`--https://alice:${CANARY}@example.com/?a=b`, "load", "plugin"],
	[
		"--baseUrl",
		"http://127.0.0.1:9",
		"add",
		"profile",
		"x",
		"--password",
		"--password",
		"deploy",
	],
];

for (const json of [false, true]) {
	SUBPROCESS_FORMS.forEach((form, i) => {
		test(`no value is printed (${json ? "JSON" : "text"}, form ${i + 1})`, async () => {
			const out = await hint(...(json ? ["--json"] : []), ...form);
			assert.ok(out.includes("must come after the command"), out);
			assert.ok(!out.includes("Did you mean"), out);
			assertNoLeak(out, "deploy", "127.0.0.1", "profile x");
		});
	});
}

test("the first misplaced flag is named, without its value", async () => {
	const out = await hint("--baseUrl", URL_WITH_CREDS, "add", "profile", "x");
	assert.ok(
		out.includes(
			"Flag --baseUrl must come after the command: c8ctl <command> [arguments] --baseUrl <value>.",
		),
		out,
	);
	assertNoLeak(out);
});

test("a `=`-joined value is not printed with the name", async () => {
	const text = await describeHint([
		`--clientSecret=${CANARY}`,
		"add",
		"profile",
	]);
	assert.match(text, /^Flag --clientSecret must come after the command/);
	assertNoLeak(text, "--clientSecret=");
});

test("an attached short-option value is not printed, even with `=` in a URL query", async () => {
	const pluginFlags: PluginFlags = {
		secure: {
			clientSecret: { type: "string", short: "s" },
			url: { type: "string", short: "u" },
		},
	};
	for (const token of [
		`-s${CANARY}`,
		`-s=${CANARY}`,
		`-u${URL_WITH_CREDS}`,
		`-u=${URL_WITH_CREDS}`,
	]) {
		const text = await describeHint([token, "secure"], pluginFlags);
		assert.ok(text.startsWith(`Flag ${token.slice(0, 2)} must come`), text);
		assertNoLeak(text, "a=b", "token=");
	}
});

test("an undeclared first token is not named", async () => {
	for (const token of [`--${CANARY}`, `-z${CANARY}`, "--zz", "-z"]) {
		const text = await describeHint([token, "list", "pi"]);
		assert.ok(
			text.startsWith(
				"Flag must come after the command: c8ctl <command> [arguments] <flag>.",
			),
			text,
		);
		assertNoLeak(text, token);
	}
});

test("an OSC 8 hyperlink flag is not named and leaks nothing", async () => {
	const text = await describeHint([
		`--\x1b]8;;https://alice:${CANARY}@example.com/x\x07from\x1b]8;;\x07`,
		"list",
		"process-instances",
	]);
	assert.ok(text.startsWith("Flag must come after"), text);
	assertNoLeak(text, "\x1b");
});

test("a short alias reused as boolean and string flag prints no value (-s collision)", async () => {
	const collisions: PluginFlags[] = [
		{
			secure: { s: { type: "string" }, region: { type: "string" } },
			other: { silent: { type: "boolean", short: "s" } },
		},
		{
			other: { silent: { type: "boolean", short: "s" } },
			secure: {
				region: { type: "string" },
				clientSecret: { type: "string", short: "s" },
			},
		},
	];
	for (const pluginFlags of collisions) {
		const text = await describeHint(
			["--region", "eu", "secure", "-s", "secure", "-s", CANARY],
			pluginFlags,
		);
		assert.ok(
			text.startsWith(
				"Flag --region must come after the command: c8ctl <command> [arguments] --region <value>.",
			),
			text,
		);
		assertNoLeak(text, " eu", "secure");
	}
});

test("only the first misplaced flag is named", async () => {
	const text = await describeHint(["--all", `--${CANARY}`, "list", "pi"]);
	assert.ok(text.startsWith("Flag --all must come after"), text);
	assertNoLeak(text);
});

test("a short-option cluster names the misplaced option, not the global one", async () => {
	const text = await describeHint(["-qz", "list", "pi"]);
	assert.ok(!text.includes("Flag -q"), text);
	assert.ok(text.startsWith("Flag must come after the command"), text);
});
