/**
 * #1440: the "Did you mean" hint for a flag placed before the command must
 * not echo credentials from argv (URL userinfo, secret query values, secret
 * flag values), in text or JSON output, and must strip terminal control
 * sequences before redacting.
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

const PW = "dummyPw1440";

async function hint(...args: string[]): Promise<string> {
	const r = await c8WithOptions(
		{ env: { C8CTL_DATA_DIR: TEXT_DATA_DIR } },
		...args,
	);
	assert.notStrictEqual(r.status, 0);
	return r.stdout + r.stderr;
}

test("--from URL userinfo is redacted in the hint", async () => {
	const out = await hint(
		"--from",
		`https://user:${PW}@127.0.0.1:9/p.tgz`,
		"load",
		"plugin",
	);
	assert.match(
		out,
		/Did you mean: c8ctl load plugin --from https:\/\/\*\*\*@127\.0\.0\.1:9\/p\.tgz/,
	);
	assert.ok(!out.includes(PW), out);
});

test("--from URL userinfo is redacted in the JSON message", async () => {
	const out = await hint(
		"--json",
		"--from",
		`https://user:${PW}@127.0.0.1:9/p.tgz`,
		"load",
		"plugin",
	);
	assert.match(out, /"message":.*Did you mean/);
	assert.ok(!out.includes(PW), out);
});

test("--baseUrl userinfo is redacted in the hint", async () => {
	const out = await hint(
		"--baseUrl",
		`http://user:${PW}@127.0.0.1:9`,
		"add",
		"profile",
		"x",
	);
	assert.match(out, /--baseUrl http:\/\/\*\*\*@127\.0\.0\.1:9/);
	assert.ok(!out.includes(PW), out);
});

test("--clientSecret value is printed as ***", async () => {
	const out = await hint(
		"--clientSecret",
		PW,
		"add",
		"profile",
		"x",
		"--baseUrl",
		"http://127.0.0.1:9",
	);
	assert.match(
		out,
		/Did you mean: c8ctl add profile x --baseUrl http:\/\/127\.0\.0\.1:9 --clientSecret \*\*\*/,
	);
	assert.ok(!out.includes(PW), out);
});

test("--clientSecret=value is printed as --clientSecret=***", async () => {
	const out = await hint(
		`--clientSecret=${PW}`,
		"add",
		"profile",
		"x",
		"--baseUrl",
		"http://127.0.0.1:9",
	);
	assert.match(out, /--clientSecret=\*\*\*/);
	assert.ok(!out.includes(PW), out);
});

test("secret query values are redacted", async () => {
	const out = await hint(
		"--from",
		`https://127.0.0.1:9/p.tgz?token=${PW}`,
		"load",
		"plugin",
	);
	assert.match(out, /Did you mean/);
	assert.ok(!out.includes(PW), out);
});

test("control sequences are stripped before redacting", async () => {
	const out = await hint(
		"--baseUrl",
		`http://user:x\u001b[31m${PW}@127.0.0.1:9`,
		"add",
		"profile",
		"x",
	);
	assert.match(out, /Did you mean/);
	assert.ok(!out.includes(PW), out);
	assert.ok(!out.includes("\u001b[31m"), out);
});

test("redactArgv masks secret flag values and URL credentials", async () => {
	const { redactArgv } = await import("../../src/core/index.ts");
	assert.deepStrictEqual(
		redactArgv([
			"add",
			"profile",
			"--clientSecret",
			PW,
			`--password=${PW}`,
			`--baseUrl=http://u:${PW}@h.example`,
			"--limit",
			"5",
		]),
		[
			"add",
			"profile",
			"--clientSecret",
			"***",
			"--password=***",
			"--baseUrl=http://***@h.example/",
			"--limit",
			"5",
		],
	);
});

test("a valueless credential flag keeps the next credential redacted", async () => {
	const { redactArgv } = await import("../../src/core/index.ts");
	assert.deepStrictEqual(
		redactArgv(["--clientSecret", "--password", PW, "--limit", "5"]),
		["--clientSecret", "***", "***", "--limit", "5"],
	);
	assert.deepStrictEqual(redactArgv(["--clientSecret", `--password=${PW}`]), [
		"--clientSecret",
		"***",
	]);
});

test("--header values are redacted", async () => {
	const { redactArgv } = await import("../../src/core/index.ts");
	const h = `Authorization: Bearer ${PW}`;
	assert.deepStrictEqual(redactArgv(["--header", h, `--header=${h}`]), [
		"--header",
		"***",
		"--header=***",
	]);
});

test("--header value is redacted in the text and JSON hint", async () => {
	for (const mode of [[], ["--json"]]) {
		const out = await hint(
			...mode,
			"--header",
			`Authorization: Bearer ${PW}`,
			"add",
			"profile",
			"x",
			"--baseUrl",
			"http://127.0.0.1:9",
		);
		assert.match(out, /Did you mean/);
		assert.ok(!out.includes(PW), out);
	}
});

test("a dash-prefixed credential value is masked, not taken for a flag", async () => {
	const { redactArgv } = await import("../../src/core/index.ts");
	for (const value of [`-${PW}`, "-keep-this-secret"]) {
		const out = redactArgv(["--password", value, "--limit", "5"]);
		assert.deepStrictEqual(out.slice(0, 2), ["--password", "***"]);
		assert.ok(!out.join(" ").includes(value), out.join(" "));
	}
});

test("a dash-prefixed password is redacted in the hint", async () => {
	const out = await hint(
		"--baseUrl",
		"http://127.0.0.1:9",
		"add",
		"profile",
		"x",
		"--password",
		"-keep-this-secret",
	);
	assert.ok(!out.includes("keep-this-secret"), out);
});

test("short aliases of credential flags are redacted", async () => {
	const { redactArgv } = await import("../../src/core/index.ts");
	const opts = { sensitiveShorts: ["s", "H"] };
	assert.deepStrictEqual(
		redactArgv(["--region", "eu", "secure", "-s", PW], opts),
		["--region", "eu", "secure", "-s", "***"],
	);
	assert.deepStrictEqual(
		redactArgv([`-s${PW}`, `-s=${PW}`, "-r", "eu"], opts),
		["-s***", "-s=***", "-r", "eu"],
	);
	// Without the command's definitions a short alias is not a credential.
	assert.deepStrictEqual(redactArgv(["-r", "eu"]), ["-r", "eu"]);
});

test("credential short aliases inside option clusters are redacted", async () => {
	const { redactArgv } = await import("../../src/core/index.ts");
	const opts = { sensitiveShorts: ["s"] };
	assert.deepStrictEqual(redactArgv(["secure", "-qs", PW], opts), [
		"secure",
		"-q***",
		"***",
	]);
	assert.deepStrictEqual(redactArgv(["secure", `-qs${PW}`], opts), [
		"secure",
		"-q***",
	]);
});

test("an alias letter inside another option's attached value fails closed", async () => {
	const { redactArgv } = await import("../../src/core/index.ts");
	const opts = { sensitiveShorts: ["s"] };
	// `s` ends the attached `-b` URL value: the whole value is masked.
	for (const host of ["hos", "dns"]) {
		const out = redactArgv([`-bhttp://u:${PW}@${host}`], opts);
		assert.deepStrictEqual(out, ["-b***"]);
	}
});

test("pending redaction survives a clustered credential alias", async () => {
	const { redactArgv } = await import("../../src/core/index.ts");
	const opts = { sensitiveShorts: ["s"] };
	assert.deepStrictEqual(
		redactArgv(["--force", "secure", "-rus", "-qs", PW], opts),
		["--force", "secure", "-r***", "***", "***"],
	);
	assert.deepStrictEqual(redactArgv(["-s", "--password", PW], opts), [
		"-s",
		"***",
		"***",
	]);
});

test("a credential value parsed as a misplaced flag is not listed", async () => {
	for (const json of [false, true]) {
		const out = await hint(
			...(json ? ["--json"] : []),
			"--password",
			`--${PW}`,
			"add",
			"profile",
			"x",
		);
		assert.ok(!out.includes(PW), out);
	}
});

test("an attached short credential value is not listed", async () => {
	const { describeMisplacedFlags, splitGlobals } = await import(
		"../../src/framework/argv-parser.ts"
	);
	const argv = [`-s${PW}`, "secure"];
	const pluginFlags = {
		secure: { clientSecret: { type: "string" as const, short: "s" } },
	};
	const { misplaced } = splitGlobals(argv);
	const text = describeMisplacedFlags({ argv, misplaced, pluginFlags });
	assert.ok(!text.includes(PW.slice(1)), text);
	assert.ok(text.includes("-s***"), text);
});

test("redactArgv keeps URL credentials out when the query contains `=`", async () => {
	const { redactArgv } = await import("../../src/core/index.ts");
	const url = "https://alice:hunter2@example.com/x?token=s3cr3t&a=b";
	const forms = [
		[`-u${url}`],
		[`-u=${url}`],
		["-u", url],
		[`--url=${url}`],
		["--url", url],
	];
	for (const argv of forms) {
		const out = redactArgv(argv).join(" ");
		for (const leak of ["alice", "hunter2", "s3cr3t", "a=b"]) {
			assert.ok(
				!out.includes(leak),
				`${argv.join(" ")} leaked ${leak}: ${out}`,
			);
		}
		assert.match(out, /\/\/\*\*\*@example\.com\/x\?<redacted>/);
	}
	assert.deepStrictEqual(redactArgv([`-u${url}`]), [
		"-uhttps://***@example.com/x?<redacted>",
	]);
});
