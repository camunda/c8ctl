/**
 * Credential redaction runs in linear time (https://github.com/camunda/c8ctl/issues/1513).
 *
 * Cluster error details pass through `redactText` (src/core/redact.ts)
 * before they are printed. Its earlier regexes rescanned a long run of `-` or `.` (and a
 * few other shapes) from every position, so a 100 KB error detail from a
 * broken or hostile endpoint stalled the CLI for seconds to minutes. These
 * tests bound the time on those inputs, for every entry point of the
 * redaction module, and check the linear scanners redact at least what the
 * regexes did (#1493 made the free-text rule stricter, never looser).
 */

import assert from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import {
	applyRedactionSpans,
	type RedactionSpan,
	redactError,
	redactJson,
	redactRequestUrl,
	redactSchemelessAddress,
	redactSecretAssignments,
	redactText,
	redactUrl,
	sanitizeTerminalText,
} from "../../src/core/index.ts";

const SIZE = 100_000;

/** Inputs that were quadratic before #1513, about 100 KB each. */
const pathological = (SIZE: number): Record<string, string> => ({
	"a run of '-'": `x ${"-".repeat(SIZE)}`,
	"a run of '.'": `x ${".".repeat(SIZE)}`,
	"alternating 'a.'": "a.".repeat(SIZE / 2),
	"alternating 'a-'": "a-".repeat(SIZE / 2),
	"a scheme-like run before '://'": `${"a.".repeat(SIZE / 2)}://`,
	"many 'a://' without '@'": "a://".repeat(SIZE / 4),
	"many 'a://@'": "a://@".repeat(SIZE / 5),
	"repeated 'password='": "password=".repeat(SIZE / 9),
	"repeated 'password-'": "password-".repeat(SIZE / 9),
	"repeated 'password=\"'": 'password="'.repeat(SIZE / 10),
	"'-' run then an assignment": `${"-".repeat(SIZE)}clientSecret=abc`,
	// Shapes of the #1493 tokenizer: noncanonical schemes, scheme-relative
	// URLs, spaced userinfo and unterminated terminal strings.
	"long scoped file: path then a colon-free run": `file:///x/node_modules/@scope/${"a".repeat(SIZE)}`,
	"repeated scoped file: URLs": "file:///x/node_modules/@scope/x.js;".repeat(
		SIZE / 36,
	),
	"many 'http:' without slashes": "http:".repeat(SIZE / 5),
	"many 'http:/' with one slash": "http:/".repeat(SIZE / 6),
	"many '//'": "//".repeat(SIZE / 2),
	"many ' //x'": " //x".repeat(SIZE / 4),
	"spaced userinfo without '@'": `https://${"a ".repeat(SIZE / 2)}`,
	"spaced userinfo then '@'": `https://${"a ".repeat(SIZE / 2)}@host`,
	"repeated multiline unresolved userinfo": "https://u:pw\n".repeat(SIZE / 13),
	"repeated unresolved userinfo": "https://u:pw ".repeat(SIZE / 13),
	"repeated spaced usernames": "https://a b:c ".repeat(SIZE / 14),
	"many '@' in one authority": `https://${"@".repeat(SIZE)}`,
	"many '?' in one URL": `https://h/${"?".repeat(SIZE)}`,
	"many OSC introducers": "\u001b]".repeat(SIZE / 2),
	"many CSI introducers": "\u001b[".repeat(SIZE / 2),
	"many escaped-quote query values": 'https://host/x?q=\\"value '.repeat(
		SIZE / 24,
	),
});
const PATHOLOGICAL = pathological(SIZE);
const QUARTER = pathological(SIZE / 4);

/** Quadratic behaviour took seconds on these; linear takes a few ms. */
const BUDGET_MS = 500;

function timed(fn: () => unknown): number {
	const start = performance.now();
	fn();
	return performance.now() - start;
}

describe("redaction runs in linear time (#1513)", () => {
	const ENTRY_POINTS: Record<string, (input: string) => unknown> = {
		redactText: (input) => redactText(input),
		"redactText (query: all)": (input) => redactText(input, { query: "all" }),
		"redactText (known URL)": (input) =>
			redactText(input, { knownUrls: ["https://u:pw@host.example/x"] }),
		redactUrl: (input) => redactUrl(input),
		redactRequestUrl: (input) => redactRequestUrl(input),
		redactSchemelessAddress: (input) => redactSchemelessAddress(input),
		redactJson: (input) => redactJson({ address: input, nested: [input] }),
		redactError: (input) =>
			redactError(new Error(input, { cause: new Error(input) })),
		sanitizeTerminalText: (input) => sanitizeTerminalText(input),
	};
	for (const [name, input] of Object.entries(PATHOLOGICAL)) {
		for (const [fn, redact] of Object.entries(ENTRY_POINTS)) {
			test(`${fn}: ${name}`, () => {
				const ms = timed(() => redact(input));
				if (ms < BUDGET_MS) return;
				// A slow runner (e.g. coverage instrumentation) can exceed the
				// budget on linear code: then check the growth instead. A quarter
				// of the input takes about a quarter of the time when linear and
				// a sixteenth when quadratic.
				const small = QUARTER[name] ?? "";
				const quarterMs = Math.max(
					timed(() => redact(small)),
					1,
				);
				const again = timed(() => redact(input));
				const ratio = Math.min(ms, again) / quarterMs;
				assert.ok(
					ratio < 8,
					`took ${Math.round(ms)} ms, ${ratio.toFixed(1)}x a quarter-size input`,
				);
			});
		}
	}

	test("a repeated-prefix known URL is matched in linear time", () => {
		const base = "https://h.example/";
		const run = (n: number) =>
			timed(() =>
				redactText(base.repeat(2 * n), {
					knownUrls: [`${base.repeat(n)}?auth=CANARY`],
				}),
			);
		const small = Math.max(run(1000), 1);
		const large = Math.min(run(4000), run(4000));
		assert.ok(
			large < BUDGET_MS || large / small < 8,
			`took ${Math.round(large)} ms, ${(large / small).toFixed(1)}x a quarter-size input`,
		);
	});

	test("overlapping known URLs starting at different offsets are both covered", () => {
		const short = "https://h.example/r.git?auth=Bearer";
		const long = `${short} CANARY`;
		const out = redactText(`npm error git+${long} failed`, {
			knownUrls: [long, `git+${short}`],
		});
		assert.ok(!out.includes("CANARY"), out);
		assert.ok(out.endsWith(" failed"), out);
	});

	test("the detail survives redaction unchanged", () => {
		const detail = `x ${"-".repeat(SIZE)}`;
		assert.strictEqual(redactText(detail), detail);
		const dots = `x ${".".repeat(SIZE)}`;
		assert.strictEqual(redactText(dots), dots);
	});
});

// The regex the linear scanner replaces, as a reference implementation.
const OLD_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/gi;

describe("linear scanners redact at least what the regexes did (#1513)", () => {
	const samples = [
		"",
		"plain text",
		"https://user:pw@host/x",
		"HTTPS://User:Pw@Host:8080/x?y=1",
		"see http://u:p@a.example.com and ftp://x:y@b.example.com/z done",
		"git+ssh://git:tok@example.com/repo.git",
		"ab_c://u:p@host",
		"_x://u:p@host",
		"1http://u:p@host",
		"-http://u:p@host",
		".a.b://u:p@host",
		"a1+b.c-d://u:p@host",
		"http://host/no-userinfo then mail ops@example.com",
		"http://u:p w@host",
		"http://u:p/w@host",
		"x://y://u:p@host",
		"://u:p@host",
		"http://@host",
		"http://a@b@c x",
		"é://u:p@host",
		"tab\thttp://u:p@host\tend",
		"http://u:p@host\nhttp://v:q@host2",
		"no scheme user:pw@host",
		"//u:pw@host/x",
	];

	// Where the #1493 free-text rule masks more than the old regex: a
	// password with whitespace or `/`, a raw `@` in the password, and a
	// scheme-relative URL. Every other sample is redacted exactly as before.
	const STRICTER: Record<string, string> = {
		"http://u:p w@host": "http://***@host",
		"http://u:p/w@host": "http://***@host",
		"http://a@b@c x": "http://***@c x",
		"//u:pw@host/x": "//***@host/x",
		// Text glued to a scheme no longer hides the URL (fail closed).
		"ab_c://u:p@host": "ab_c://***@host",
		"_x://u:p@host": "_x://***@host",
		"1http://u:p@host": "1http://***@host",
		// A dotted host after an earlier `@` does not prove the password
		// ended: the text up to the later scheme is masked (fail closed).
		"see http://u:p@a.example.com and ftp://x:y@b.example.com/z done":
			"see http://***@b.example.com/z done",
		"http://u:p@host\nhttp://v:q@host2": "http://***@host2",
	};

	for (const sample of samples) {
		test(`redactText: ${JSON.stringify(sample)}`, () => {
			assert.strictEqual(
				redactText(sample),
				STRICTER[sample] ?? sample.replace(OLD_USERINFO, "$1***@"),
			);
		});
	}

	const OLD_ASSIGNMENT_START =
		/(?<![A-Za-z0-9_])([A-Za-z0-9_.-]*?(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token))(["']?\s*[=:]\s*)/gi;
	const VALUE =
		/"(?:[^"\\\n]|\\.)*(?:"|\\?$)|'(?:[^'\\\n]|\\.)*(?:'|\\?$)|\S+/my;

	/** The assignment redaction as it was before #1513. */
	function oldRedactAssignments(text: string): string {
		const spans: RedactionSpan[] = [];
		for (const m of text.matchAll(OLD_ASSIGNMENT_START)) {
			const at = (m.index ?? 0) + m[0].length;
			VALUE.lastIndex = at;
			const v = VALUE.exec(text);
			if (!v || v[0].length === 0) continue;
			const quote = v[0][0] === '"' || v[0][0] === "'" ? v[0][0] : "";
			spans.push({
				start: at,
				end: at + v[0].length,
				replacement: `${quote}***${quote}`,
			});
		}
		return applyRedactionSpans(text, spans);
	}

	const assignments = [
		"clientSecret=abc",
		'CAMUNDA_CLIENT_SECRET="a b c" next',
		'{"password": "x\\"y", \'apiKey\': \'z\'}',
		"password=password=password= tail",
		"a.b-c.password: v",
		"x_password=v",
		"_secret=v",
		"mypwd = v",
		"secretsecret=v",
		"password_secret=v",
		"api-key:v access_token=t refresh-token: r bearerToken=b",
		"no assignment here",
		"password",
		'password="unterminated',
		"PASSWORD=v1 Password=v2",
		"pwd=a\"b pwd='c' pwd=d",
		"token=1 password=x\npassword='y\nz'",
	];

	for (const sample of assignments) {
		test(`redactSecretAssignments: ${JSON.stringify(sample)}`, () => {
			assert.strictEqual(
				redactSecretAssignments(sample),
				oldRedactAssignments(sample),
			);
		});
	}

	test("redacts credentials in scheme-less and noncanonical URLs", () => {
		const out = redactText(
			'HTTPS://User:Pw1@Host.Example.COM:443/./x?tok=1 and clientSecret="s3"',
		);
		assert.ok(!out.includes("Pw1"), out);
		assert.ok(!out.includes("s3"), out);
		const schemeless = redactText("connect user:pw2@host password=pw3");
		assert.ok(!schemeless.includes("pw3"), schemeless);
	});
});

describe("CLI prints a long error detail without delay (#1513)", () => {
	let server: Server;
	let baseUrl: string;
	let dataDir: string;
	const detail = `x ${"-".repeat(200_000)}`;

	before(async () => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-redact-linear-"));
		server = createServer((_req, res) => {
			res.writeHead(400, { "Content-Type": "application/problem+json" });
			res.end(JSON.stringify({ title: "BAD_REQUEST", status: 400, detail }));
		});
		await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
		const address = server.address();
		assert.ok(address !== null && typeof address === "object");
		baseUrl = `http://127.0.0.1:${address.port}/x`;
	});

	after(async () => {
		await new Promise<void>((res) => server.close(() => res()));
		rmSync(dataDir, { recursive: true, force: true });
	});

	test("get topology with a 200 KB '-' detail", async () => {
		const cli = resolve(import.meta.dirname, "..", "..", "src", "index.ts");
		const start = performance.now();
		// Spawn asynchronously: the mock server runs in this process.
		const child = spawn(
			process.execPath,
			["--experimental-strip-types", cli, "get", "topology"],
			{
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...process.env,
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: dataDir,
					CAMUNDA_BASE_URL: baseUrl,
					CAMUNDA_AUTH_STRATEGY: "NONE",
				},
			},
		);
		let output = "";
		child.stdout.on("data", (d) => {
			output += String(d);
		});
		child.stderr.on("data", (d) => {
			output += String(d);
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
		const status = await new Promise<number | null>((res) =>
			child.on("close", (code) => res(code)),
		);
		clearTimeout(timer);
		const ms = performance.now() - start;
		assert.notStrictEqual(status, 0);
		// About 45 s with quadratic redaction; startup dominates otherwise.
		assert.ok(ms < 20_000, `took ${Math.round(ms)} ms`);
		assert.ok(output.includes("-".repeat(1000)), "the detail is printed");
	});
});
