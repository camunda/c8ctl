/**
 * The shared adversarial corpus for `src/core/redact.ts`
 * (https://github.com/camunda/c8ctl/issues/1493).
 *
 * One table per rule: input, expected output, and where the case came from.
 * A new finding becomes a row here, not a new code path (the guard in
 * `redact-boundary.test.ts` rejects redactors outside the module).
 *
 * - Rule 1, known URL values: `redactUrl` (whole userinfo becomes `***`,
 *   query kept) and `redactRequestUrl` (userinfo and secret-looking
 *   parameters masked).
 * - Rule 2, free text: `redactText`, a linear tokenizer that over-masks
 *   rather than leaks.
 * - Rule 3, errors and causes: `redactError`, an allow-list copy.
 *
 * Terminal control sequences are stripped before any rule runs
 * (https://github.com/camunda/c8ctl/pull/1429): the WHATWG parser
 * percent-encodes ESC, after which a sequence can no longer be removed.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { inspect } from "node:util";
import {
	redactError,
	redactJson,
	redactRequestUrl,
	redactSchemelessAddress,
	redactText,
	redactUrl,
} from "../../src/core/index.ts";

interface Row {
	readonly input: string;
	readonly expected: string;
	readonly source: string;
}

const ESC = "\u001b";

/** Rule 2: free text (`redactText`). */
const FREE_TEXT: readonly Row[] = [
	// #1493 (issue comment): whitespace inside the userinfo.
	{
		input: "see https://alice:123 456@host.example/api now",
		expected: "see https://***@host.example/api now",
		source: "#1493: password '123 456' reads as a port",
	},
	{
		input: "https://al ice:pw9@host.example/api",
		expected: "https://***@host.example/api",
		source: "#1493: whitespace in the username",
	},
	{
		input: "GET https://host:8080 failed; contact ops@corp.com",
		expected: "GET https://***@corp.com",
		source: "#1493: fail closed, prose after a URL may be over-masked",
	},
	{
		input: "GET https://host.example/a fails; mail me@x.example",
		expected: "GET https://host.example/a fails; mail me@x.example",
		source: "#1493: a path ends the URL, prose is kept",
	},
	// #1429: userinfo before `?`/`#`, quotes and semicolons.
	{
		input: "https://u:pw@host.example/x?y=1#z",
		expected: "https://***@host.example/x?y=1#z",
		source: "#1429: canonical userinfo",
	},
	{
		input: "http://u:p/w@host.example/x tail",
		expected: "http://***@host.example/x tail",
		source: "#1429: '/' in the password",
	},
	{
		input: "http://u:p?w@host.example/x",
		expected: "http://***@host.example/x",
		source: "#1429: '?' in the password",
	},
	{
		input: "http://u:p#w@host.example/x",
		expected: "http://***@host.example/x",
		source: "#1429: '#' in the password",
	},
	{
		input: "http://a@b@c.example x",
		expected: "http://***@c.example x",
		source: "#1429: raw '@' in the password, last '@' wins",
	},
	{
		input: `"https://user:pa ss'q@host.example/x" then 'other text'`,
		expected: `"https://***@host.example/x" then 'other text'`,
		source: "#1429: quotes and whitespace in the password",
	},
	{
		input:
			"https://a:s1@h1.example;https://c:s2;x@h2.example/p;https://h3.example",
		expected:
			// Fail closed: the first password may run on to the last `@`.
			"https://***@h2.example/p;https://h3.example",
		source: "#1429: semicolon-separated URLs",
	},
	{
		input: "a://b://u:p@host.example",
		expected: "a://b://***@host.example",
		source: "#1429: nested scheme",
	},
	{
		input: "see https://h.example/p?access_token=abc;x=1",
		expected: "see https://h.example/p?access_token=***;x=1",
		source: "#1429: ';' separates query parameters",
	},
	{
		input: "https://h.example/a?page=2&sig=abc",
		expected: "https://h.example/a?page=2&sig=***",
		source: "#1429: only secret-looking parameters are masked",
	},
	// Noncanonical and scheme-less URLs.
	{
		input: "HTTPS://User:Pw@Host.Example:8080/x",
		expected: "HTTPS://***@Host.Example:8080/x",
		source: "noncanonical: upper-case scheme",
	},
	{
		input: "HTTP:/u:pw@host.example/x",
		expected: "HTTP:/***@host.example/x",
		source: "noncanonical: one slash",
	},
	{
		input: "https:u:pw@host.example",
		expected: "https:***@host.example",
		source: "noncanonical: no slash",
	},
	{
		input: "http:\\\\u:pw@host.example/x",
		expected: "http:\\\\***@host.example/x",
		source: "noncanonical: backslashes",
	},
	{
		input: "x //u:pw@host.example/x y",
		expected: "x //***@host.example/x y",
		source: "scheme-relative URL",
	},
	{
		input: "git+ssh://git:tok@example.com/repo.git",
		expected: "git+ssh://***@example.com/repo.git",
		source: "custom scheme",
	},
	{
		input: "Maintained by team@camunda.com",
		expected: "Maintained by team@camunda.com",
		source: "an email without a scheme is not a URL",
	},
	// Terminal sequences are stripped before redaction (#1429).
	{
		input: `http://u:p${ESC}[31mw@host.example/x`,
		expected: "http://***@host.example/x",
		source: "#1429: CSI inside the password",
	},
	{
		input: `x ${ESC}]8;;http://u:pw@h.example/\u0007link${ESC}]8;;\u0007 y`,
		expected: "x link y",
		source: "#1429: OSC 8 hyperlink with credentials",
	},
	// Secret assignments (#1427 seeds).
	{
		input: 'token request failed: clientSecret="abc def" and more',
		expected: 'token request failed: clientSecret="***" and more',
		source: "#1427: quoted assignment",
	},
	{
		input: '{"url":"http://h/a?q=1","password":"p@ss s3cr3t tail"}',
		expected: '{"url":"http://h/a?q=1","password":"***"}',
		source: "#1427: compact JSON after a URL with a query",
	},
	{
		input: "CAMUNDA_CLIENT_SECRET=abc next",
		expected: "CAMUNDA_CLIENT_SECRET=*** next",
		source: "#1427: environment-style assignment",
	},
	// Review round 5 (https://github.com/camunda/c8ctl/pull/1543).
	{
		input: "https://u:pa\nss@host.example/x",
		expected: "https://***@host.example/x",
		source: "#1543: line break inside URL userinfo (WHATWG drops it)",
	},
	{
		input: "https://u:pa\nss more",
		expected: "https://*** more",
		source:
			"#1543: unresolved userinfo masked across a line break (WHATWG drops it)",
	},
	{
		input: "https://u:prefix first@mid CANARY@host.example/x",
		expected: "https://***@host.example/x",
		source: "#1543: earlier @ after whitespace does not end the userinfo",
	},
	{
		input: "see https://host.example/x?password:CANARY",
		expected: "see https://host.example/x?password:***",
		source: "#1543: colon assignment inside a query",
	},
	{
		input: "see https://host.example/x?q=clientSecret=CANARY",
		expected: "see https://host.example/x?q=clientSecret=***",
		source: "#1543: secret assignment nested in a query value",
	},
	{
		input: "https://host.example/x?password=abc&page=2",
		expected: "https://host.example/x?password=***&page=2",
		source: "#1543: a secret parameter keeps later parameters readable",
	},
];

/** Rule 1: a single known URL value. */
const URL_VALUES: readonly (Row & { fn: (url: string) => string })[] = [
	{
		fn: redactUrl,
		input: "https://user:pw@host.example/a?b=1",
		expected: "https://***@host.example/a?<redacted>",
		source: "rule 1: canonical, a displayed URL hides its whole query",
	},
	{
		fn: redactUrl,
		input: "https://u:p/w@host.example/x",
		expected: "(invalid URL)",
		source: "#1429: '@' outside the parsed authority fails closed",
	},
	{
		fn: redactUrl,
		input: "user:pw@host.example",
		expected: "(invalid URL)",
		source: "scheme-less value fails closed",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example/api;token=CANARYa/CANARYtail",
		expected: "https://host.example/api;token=***",
		source: "#1644: matrix secret value with a '/' suffix stays masked",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example/api&token=CANARY/x",
		expected: "https://host.example/api&token=***",
		source: "#1644: '&token=' in a path is masked",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example;token=CANARY/x",
		expected: "https://host.example;token=***/",
		source: "#1644: matrix-like authority parameter is masked",
	},
	{
		fn: redactRequestUrl,
		input: "https://bad host/password=CANARY",
		expected: "https://bad host/password=***",
		source: "#1644: parser-rejected URL masks password= in its path",
	},
	{
		fn: redactRequestUrl,
		input: "password=CANARY",
		expected: "password=***",
		source: "#1644: non-URL value masks password=",
	},
	{
		fn: redactRequestUrl,
		input: "data:text/plain,password=CANARY",
		expected: "data:text/plain,password=***",
		source: "#1644: data: value masks password=",
	},
	{
		fn: redactRequestUrl,
		input: "user:pw@host.example",
		expected: "***@host.example",
		source: "scheme-less request URL keeps its host",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example/a;token=sec@canarytail/",
		expected: "(invalid URL)",
		source: "#1644: ';' before an outside '@' masks the secret to the end",
	},
	{
		fn: redactRequestUrl,
		input: "https://bad host/api;token=CANARY",
		expected: "https://bad host/api;token=***",
		source: "#1644: unparseable URL keeps matrix parameters masked",
	},
	{
		fn: redactRequestUrl,
		input: "host.example/api;token=CANARY",
		expected: "host.example/api;token=***",
		source: "#1644: scheme-less address keeps matrix parameters masked",
	},
	{
		fn: redactRequestUrl,
		input: "https://user:CANARY/v2",
		expected: "https://user:***/v2",
		source: "#1644: malformed authority masks its non-numeric port",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example/api;to%1B[31mken=prefix/CANARYtail/v2",
		expected: "https://host.example/api;to%1B[31mken=***",
		source: "#1644: an encoded control in a matrix name does not hide it",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example/api;to%C2%9B31mken=prefix/CANARYtail/v2",
		expected: "https://host.example/api;to%C2%9B31mken=***",
		source:
			"#1644: a UTF-8-encoded C1 escape in a matrix name does not hide it",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example/api;to%1B]0;t%07ken=prefix/CANARYtail/v2",
		expected: "https://host.example/api;***;t%07ken=***",
		source:
			"#1644: an encoded OSC split at its ';' does not hide a matrix name",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example/a?to%1Bken=prefix/CANARYtail",
		expected: "https://host.example/a?<redacted>",
		source: "#1644: an encoded control in a query name does not hide it",
	},
	{
		fn: redactRequestUrl,
		input: "http://keycloak.example:8080/v2/process-instances",
		expected: "http://keycloak.example:8080/v2/process-instances",
		source: "#1644: a secret-like hostname keeps its port and path",
	},
	{
		fn: redactRequestUrl,
		input: "http://u@authhost.example:8443/v2",
		expected: "http://***@authhost.example:8443/v2",
		source: "#1644: host:port after userinfo is not an assignment",
	},
	{
		fn: redactRequestUrl,
		input: "https://u:p/w@host.example/x",
		expected: "https://***@host.example/x",
		source: "#1429: '/' in the password of a request URL",
	},
	{
		fn: redactRequestUrl,
		input: "https://user:pass@host.example/a?b=1&token=x",
		expected: "https://***@host.example/a?b=1&token=***",
		source: "rule 1: userinfo and secret parameters",
	},
	{
		fn: redactRequestUrl,
		input: "https://see.example/x?auth=Bearer abc def",
		expected: "https://see.example/x?auth=***",
		source: "#1429: a secret parameter of a single URL spans whitespace",
	},
	{
		fn: redactRequestUrl,
		input: `https://u:p${ESC}[31mw@host.example/x`,
		expected: "https://***@host.example/x",
		source: "#1429: ESC stripped before parsing",
	},
	{
		fn: redactSchemelessAddress,
		input: "//u:pw@127.0.0.1:59999/x?tok=s",
		expected: "//***@127.0.0.1:59999/x?<redacted>",
		source: "#1516: scheme-less address",
	},
	{
		fn: redactRequestUrl,
		input: "/https://user:PWX@host.example/v2",
		expected: "***@host.example/v2",
		source: "#1644: relative path with embedded userinfo",
	},
	{
		fn: redactRequestUrl,
		input: "/user:PWX#frag@host.example/v2",
		expected: "<redacted>",
		source: "#1644: relative path with ambiguous userinfo",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example/api&token=CAN@canarytail/",
		expected: "(invalid URL)",
		source: "#1644: secret value with '@' masked to the end",
	},
	{
		fn: redactRequestUrl,
		input: "/v2/password=CAN@tail",
		expected: "(invalid URL)",
		source: "#1644: relative secret value with '@'",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example;token=CAN@tail/x",
		expected: "(invalid URL)",
		source: "#1644: authority secret value with '@'",
	},
	{
		fn: redactRequestUrl,
		input: "//user:12345?token=CANARY@host.example/v2",
		expected: "(invalid URL)",
		source: "#1644: scheme-less userinfo before a masked '@'",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example:pw?token=CANARY@CANARYtail/v2",
		expected: "(invalid URL)",
		source: "#1644: masked '@' never shows the suffix as a host",
	},
	{
		fn: redactRequestUrl,
		input: "https://canaryuser;token=CANARY@host.example/x",
		expected: "(invalid URL)",
		source: "#1644: token-only userinfo fails closed",
	},
	{
		fn: redactRequestUrl,
		input: "password = CANARY",
		expected: "password =***",
		source: "#1644: whitespace around '='",
	},
	{
		fn: redactRequestUrl,
		input: "data:text/plain,password:CANARY",
		expected: "data:text/plain,password:***",
		source: "#1644: ':' separator",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example/a;token =first/CANARYtail",
		expected: "https://host.example/a;token%20=***",
		source: "#1644: whitespace in a secret parameter name",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example/a=b/password=CANARY",
		expected: "https://host.example/a=b/password=***",
		source: "#1644: secret nested after a non-secret assignment",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example;token!=canarysecret/v2",
		expected: "https://host.example;token!=***/",
		source: "#1644: punctuation-bearing secret name in authority",
	},
	{
		fn: redactRequestUrl,
		input: "https://host.example/a;token[]=first/CANARYtail",
		expected: "https://host.example/a;token[]=***",
		source: "#1644: punctuation-bearing secret name in path",
	},
];

describe("redaction corpus: free text (rule 2)", () => {
	for (const row of FREE_TEXT) {
		test(`${row.source}: ${JSON.stringify(row.input)}`, () => {
			assert.equal(redactText(row.input), row.expected);
		});
	}

	test("a known URL is replaced in every spelling", () => {
		const known = "https://u:pw@Host.Example/x";
		const out = redactText(`a ${known} b https://u:pw@host.example/x c`, {
			knownUrls: [known],
		});
		assert.ok(!out.includes("pw"), out);
	});

	for (const input of [
		"https://pre@CANARY://suffix@host.example/x",
		"https://u:123/@CANARY://suffix@host.example/x",
		"failed 401\r//u:CANARY@host.example/x?tok=QUERY_CANARY",
		"failed 401\u0000//u:CANARY@host.example/x?tok=QUERY_CANARY",
		"failed 401\u001b[0m//u:CANARY@host.example/x?tok=QUERY_CANARY",
	]) {
		test(`#1543: no leak from ${JSON.stringify(input)}`, () => {
			const out = redactText(input, { query: "all" });
			assert.ok(!out.includes("CANARY"), out);
		});
	}

	test("#1543: a known URL is replaced in its raw serialized spelling", () => {
		const raw = "https://host.example/x\u001b[31m?tok=CANARY";
		const out = redactText(`failed ${new URL(raw).href} end`, {
			knownUrls: [raw],
		});
		assert.ok(!out.includes("CANARY"), out);
	});

	test("query: all masks every query and fragment (#1516)", () => {
		assert.equal(
			redactText("https://h.example/a?x=1#f and http://u:p@x.example/y?q", {
				query: "all",
			}),
			"https://h.example/a?<redacted> and http://***@x.example/y?<redacted>",
		);
	});
});

describe("redaction corpus: known URL values (rule 1)", () => {
	for (const row of URL_VALUES) {
		test(`${row.source}: ${JSON.stringify(row.input)}`, () => {
			assert.equal(row.fn(row.input), row.expected);
		});
	}
});

describe("redaction corpus: errors and causes (rule 3)", () => {
	const SECRET = "s3cr3t-value";
	const pw = ["pass", "word"].join("");
	const binary = new Uint8Array(Buffer.from(SECRET));
	const throwing = {};
	Object.defineProperty(throwing, pw, {
		enumerable: true,
		get() {
			throw new Error("boom");
		},
	});
	const rows: readonly { cause: unknown; source: string }[] = [
		{ cause: { [pw]: SECRET }, source: "#1427: credential-named property" },
		{
			cause: Object.assign(() => undefined, { [pw]: SECRET }),
			source: "#1427: callable cause",
		},
		{ cause: { data: binary }, source: "#1427: binary view" },
		{
			cause: Object.assign([], { 4294967295: { [pw]: SECRET } }),
			source: "#1427: index-like own key on an array",
		},
		{
			cause: new Map([[pw, SECRET]]),
			source: "#1427: iterator-based collection",
		},
		{
			cause: { headers: new Headers({ authorization: `Bearer ${SECRET}` }) },
			source: "#1427: Headers",
		},
		{
			cause: new Request(`http://localhost/?token=${SECRET}`),
			source: "#1427: native Request",
		},
		{ cause: throwing, source: "#1427: throwing getter" },
		{
			cause: Object.fromEntries(
				Array.from({ length: 5000 }, (_, i) => [`k${i}`, SECRET]),
			),
			source: "#1427: unbounded own properties",
		},
		{
			cause: Object.assign(new Error("x"), { url: `http://u:${SECRET}@h/` }),
			source: "#1427: credential URL in an extra property",
		},
		{
			cause: new Error(`token failed: client_secret=${SECRET}`),
			source: "#1427: secret in a nested message",
		},
		{
			cause: new AggregateError([new Error(`http://u:${SECRET}@h/x`)], "x"),
			source: "#1427: aggregate member",
		},
	];

	for (const row of rows) {
		test(row.source, () => {
			const copy = redactError(
				new Error("request failed", { cause: row.cause }),
			);
			assert.ok(copy instanceof Error);
			assert.equal(copy.message, "request failed");
			const shown = inspect(copy, { depth: null, showHidden: true });
			assert.ok(!shown.includes(SECRET), shown);
			assert.ok(!JSON.stringify(redactJson(copy)).includes(SECRET));
		});
	}

	test("a deep chain is cut at the depth cap", () => {
		let deep: Error = new Error(`leaf ${SECRET}`);
		for (let i = 0; i < 50; i++) deep = new Error(`l${i}`, { cause: deep });
		const shown = inspect(redactError(deep), { depth: null });
		assert.ok(!shown.includes(SECRET));
	});

	test("code, status and problem fields survive", () => {
		const error = Object.assign(new Error("bad request"), {
			code: "E_BAD",
			status: 400,
			title: "Bad Request",
			detail: `see http://u:${SECRET}@h/x`,
			config: { headers: { authorization: SECRET } },
		});
		const copy = redactError(error);
		assert.ok(copy instanceof Error);
		assert.equal(Reflect.get(copy, "code"), "E_BAD");
		assert.equal(Reflect.get(copy, "status"), 400);
		assert.equal(Reflect.get(copy, "title"), "Bad Request");
		assert.equal(Reflect.get(copy, "detail"), "see http://***@h/x");
		assert.equal(Reflect.get(copy, "config"), undefined);
	});
});

describe("redaction corpus: review findings on https://github.com/camunda/c8ctl/pull/1543", () => {
	const leaks = [
		// Review round 22: user:password at EOF, across a removed line break
		// past the lookahead, and through scheme-like password segments.
		"failed: https://u:CANARY",
		"failed: https://u:CANARY/path",
		`https://u:pre@fix CANARY${"x".repeat(300)} \nsuffix@host.example/x`,
		"https://u:pre@fix CANARY://suffix@host.example/x",
		"https://u:pre@fix;CANARY://suffix@host.example/x",
		"https://u:pre@fix,CANARY://suffix@host.example/x",
		// Review round 21: every later `@` on the line may end the userinfo.
		"https://pre@part/with one@mid CANARY@host/x",
		`https://u:pre@fix CANARY ${"a ".repeat(140)}suffix@host/x`,
		"https://u:pre@fix:CANARY://suffix@host.example/x",
		"https://u:pre@fix?CANARY://suffix@host.example/x",
		"https://u:pre@fix#CANARY://suffix@host.example/x",
		// Review round 12: lookahead measured from the whitespace, username-only
		// spaced userinfo, numeric password prefix followed by whitespace.
		`https://u:${"a".repeat(260)} first@mid CANARY@host.example/x`,
		"http:CANARY suffix@host.example/x",
		"//CANARY suffix@host.example/x",
		"https://u:123 CANARY/with space@host.example/x",
		"https://u:CANARY/with space@host/x",
		"https:/\n/u:CANARY@host.example/x",
		"https:\nu:CANARY@host.example/x",
		"https://al\nice:CANARY@host.example/x",
		"https://u:pre@fix\nCANARY@host.example/x",
		"//u:CANARY suffix@host/x",
		"http:u:CANARY suffix@host/x",
		`see https://u:CANARY ${"x".repeat(260)}@host/x`,
		`see https://u:CANARY ${"x".repeat(300)}`,
		`https://u:123 CANARY${"x".repeat(300)}@host.example/x`,
		`https://u:pre@fix CANARY${"x".repeat(300)}@host.example/x`,
		`https://user@domain:CANARY${"x".repeat(260)} tail@host.example/x`,
		"failed 401\r// u:CANARY@host.example/x",
		"failed 401\0// u:CANARY@host.example/x",
		'see https://host/x?clientSecret="prefix CANARY"',
		"see https://api.example/x?token=prefix@CANARY",
		"see https://api.example/x?token=pre@fix&a=CANARY@host",
		'https://u:prefix/" CANARY@host/x',
		'{"url":"https://u:prefix/" CANARY@host/x"}',
		"see https://u:CANARY://suffix@host/x",
		`https://u:prefix/CANARY ${"x".repeat(260)}@host/x`,
		`https://u:prefix/ ${"x".repeat(260)}CANARY@host/x`,
		`https://u:prefix/CANARY ${"x".repeat(300)}`,
		"https://u:123/CANARY suffix@host/x",
		"https://u:pre@fix CANARY http://suffix@host/x",
		"https://u:123/x CANARY@host/x",
		"https://u:pw@part CANARY@host/x",
		'see https://host/x?client%53ecret="prefix CANARY"',
		'see https://host/x?clientSe\ncret="prefix CANARY"',
		"https://u:pre@CANARY://suffix@host.example/x",
		`https://${"a".repeat(257)}:CANARY 456@host.example/x`,
		"https://al ice:prefix@part CANARY@host.example/x",
		"see https://al ice:CANARY/with space@host/x",
		"see ///u:CANARY@host/x",
		"see ////u:CANARY@host/x",
		"https://pre@CANARY/with space@host.example/x",
		"request failed: // u:CANARY@host.example/x",
		"/// u:CANARY@host.example/x",
		"request failed: // CANARY@host.example/x",
		"/// CANARY@host.example/x",
		"request failed: http: u:CANARY@host.example/x",
		"HTTP:/ u:CANARY@host.example/x",
		"https:\\ u:CANARY@host.example/x",
		"failed 401\rhttps://u:CANARY@host/x",
		"failed 401\u0000https://u:CANARY@host/x",
		"failed 401\u001b[0mhttps://u:CANARY@host/x",
		// Tabs, CR and LF the WHATWG parser removes, in scheme and host.
		"https\t://u:CANARY@host.example/x",
		"ht\ntps:u:CANARY@host.example/x",
		"ht\r\ntps://u:CANARY@host.example/x",
		"https://\n/u:CANARY@host.example/x",
		"https://\t/u:CANARY@host.example/x",
		"https://u:CANARY@ho\tst.example/x",
		"https://u:CANARY@ho\nst.example/x",
		"https://u:CANARY@ho\rst.example/x",
		"https://u:CANA\r\nRY@host.example/x",
		"https://al ice:CANARY\n@host.example/x",
		"https://CANARY\n@host.example/x",
		'https://u:pre@fix/" CANARY@host.example/x',
		// Split query names and values, and line breaks before a URL.
		"see https://host/x?to\tken=CANARY",
		"see https://host/x?to\nken=CANARY",
		"see https://host/x?token=prefix\nCANARY",
		"failed 401\nhttps://u:CANARY@host/x",
		"failed\n//u:CANARY@host/x",
		"failed\nhttps:u:CANARY@host/x",
		"failed\thttps:u:CANARY@host/x",
		// Numeric-prefix passwords continuing through whitespace.
		"https://u:123/prefix@part CANARY@host.example/x",
		"https://u:123 prefix@part CANARY@host.example/x",
		// Quote and scheme boundaries measured from the delimiter.
		`https://u:${"a".repeat(260)}@fix/" CANARY@host.example/x`,
		`https://u:${"a".repeat(260)}@CANARY://suffix@host.example/x`,
		// Scheme-relative URLs with backslashes.
		"see \\\\u:CANARY@host.example/x",
		"see /\\u:CANARY@host.example/x",
		"see \\/u:CANARY@host.example/x",
	];
	test("a request URL with a split query name is masked", () => {
		for (const input of [
			"https://host/x?to\nken=CANARY",
			"https://host/x?to\tken=CANARY&a=1",
			"https://host/x?token=pre\nCANARY",
		]) {
			assert.ok(!redactRequestUrl(input).includes("CANARY"), input);
		}
	});
	test("a request URL with an encoded non-CSI escape in a query name is masked", () => {
		for (const input of [
			"https://host/x?to%1BMken=CANARY",
			"https://host/x?to%1B]0;t%07ken=CANARY",
			"https://host/x?to%1B%5D0;t%1B%5Cken=CANARY",
			"https://host/x?to%1B(Bken=CANARY",
			"https://host/x?to%C2%9D0;t%C2%9Cken=CANARY",
		]) {
			const out = redactRequestUrl(input);
			assert.ok(!out.includes("CANARY"), `${input} -> ${out}`);
		}
	});
	test("a request URL keeps userinfo masked when its password holds a #", () => {
		for (const input of [
			"http://user:12345#CANARY@host.example/v2",
			"http://user:CANARY#x@host.example/v2#frag",
		]) {
			const out = redactRequestUrl(input);
			assert.ok(!out.includes("12345"), `${input} -> ${out}`);
			assert.ok(!out.includes("CANARY"), `${input} -> ${out}`);
			assert.ok(!out.includes("user"), `${input} -> ${out}`);
		}
	});
	test("query: all masks a query behind a tab or line break in the scheme", () => {
		for (const input of [
			"see htt\nps:host.example/x?tok=CANARY",
			"see htt\tps://host.example/x?q=CANARY",
			"see https:/\r/host.example/x?q=CANARY",
		]) {
			const out = redactText(input, { query: "all" });
			assert.ok(!out.includes("CANARY"), out);
		}
	});
	test("a masked span never swallows a trailing line break", () => {
		assert.equal(
			redactText("see https://host.example/x?q=1\n next", { query: "all" }),
			"see https://host.example/x?<redacted>\n next",
		);
	});
	for (const input of leaks) {
		test(`no CANARY survives: ${input.slice(0, 60)}`, () => {
			assert.ok(!redactText(input).includes("CANARY"), redactText(input));
			const err = redactError(new Error(input));
			assert.ok(err instanceof Error);
			assert.ok(!err.message.includes("CANARY"), err.message);
		});
	}

	test("prose after a URL path and a port stays readable", () => {
		assert.equal(
			redactText("see https://host/x then mail bob@example.com"),
			"see https://host/x then mail bob@example.com",
		);
		assert.equal(
			redactText("see https://host:8080/x then more"),
			"see https://host:8080/x then more",
		);
		assert.equal(
			redactText(`see https://host:8080/x ${"y".repeat(300)} bob@example.com`),
			`see https://host:8080/x ${"y".repeat(300)} bob@example.com`,
		);
		assert.equal(
			redactText("https://u:pw@host/x and more"),
			"https://***@host/x and more",
		);
	});

	test("every aggregate member counts against the error budget", () => {
		const errors = Array.from({ length: 10_000 }, (_, i) => `e${i}`);
		const out = redactError(new AggregateError(errors, "many"));
		assert.ok(out instanceof AggregateError);
		assert.ok(out.errors.length < 300);
		const sparse: unknown[] = [];
		sparse.length = 10_000_000;
		const holder = Object.assign(new Error("sparse"), { errors: sparse });
		const start = performance.now();
		redactError(holder);
		assert.ok(performance.now() - start < 500);
	});

	test("a throwing errors element is dropped, not thrown", () => {
		const errors: unknown[] = [new Error("a")];
		Object.defineProperty(errors, 1, {
			get() {
				throw new Error("boom");
			},
		});
		const holder = Object.assign(new Error("x"), { errors });
		const out = redactError(holder);
		assert.ok(out instanceof Error);
		const kept = Reflect.get(out, "errors");
		assert.ok(Array.isArray(kept));
		assert.equal(kept.length, 1);
	});
});

describe("review round 20 fail-open variants", () => {
	test("exhausted budget with a spaced username masks the password", () => {
		const url = `https://al ${"a".repeat(257)}:CANARY@host.example/x`;
		assert.ok(!redactText(url).includes("CANARY"));
		const out = redactError(new Error(url));
		assert.ok(out instanceof Error);
		assert.ok(!out.message.includes("CANARY"));
	});

	for (const url of [
		"https://pre@CANARY/with more spaces@host.example/x",
		"https://pre@CANARY/with  space@host.example/x",
		"https://u:pre@fix/CANARY://suffix@host.example/x",
	]) {
		test(`credential suffix is masked: ${url}`, () => {
			assert.ok(!redactText(url).includes("CANARY"), redactText(url));
			const out = redactError(new Error(url));
			assert.ok(out instanceof Error);
			assert.ok(!out.message.includes("CANARY"), out.message);
		});
	}

	test("long-path glued query is masked", () => {
		const text = `failed 401\r//host.example/${"x".repeat(260)}?q=CANARY`;
		const out = redactText(text, { query: "all" });
		assert.ok(!out.includes("CANARY"), out);
		const err = redactError(new Error(text), { query: "all" });
		assert.ok(err instanceof Error);
		assert.ok(!err.message.includes("CANARY"));
	});

	test("repeated long colon-free words stay linear", () => {
		const text = `//${"a".repeat(300)} `.repeat(4000);
		const start = performance.now();
		redactText(text);
		// ~1.2 MB: linear takes ~60 ms, ~450 ms under the coverage run's
		// V8 instrumentation, and CI runners are slower again. Quadratic
		// behaviour on this input takes minutes, so 5 s still catches it.
		const ms = performance.now() - start;
		assert.ok(ms < 5000, `took ${Math.round(ms)} ms`);
	});

	for (const [name, sep] of [
		["CR", "\r"],
		["NUL", "\u0000"],
		["ANSI reset", `${ESC}[0m`],
	] as const) {
		test(`query-only scheme-relative URL glued after ${name} is masked`, () => {
			const out = redactText(`failed 401${sep}//host.example/x?q=CANARY`, {
				query: "all",
			});
			assert.ok(!out.includes("CANARY"), out);
		});
	}
});

describe("review round 22: quoted query values with query all", () => {
	test("a quoted query value is masked through its closing quote", () => {
		const text = 'failed: https://host/x?q="prefix CANARY"';
		assert.ok(!redactText(text, { query: "all" }).includes("CANARY"));
		const err = redactError(new Error(text), { query: "all" });
		assert.ok(err instanceof Error && !err.message.includes("CANARY"));
	});
	test("a later well-known URL is masked with the first (fail closed)", () => {
		// The later URL may be the rest of the first password, so it is
		// masked through its `@` too.
		assert.equal(
			redactText("http://u:p@host\nhttp://v:q@host2"),
			"http://***@host2",
		);
	});
	test("a password running on into a later URL does not leak", () => {
		for (const sep of ["\n", "\t", " "]) {
			const text = `https://u:pre@fix CANARY${sep}http://suffix@host/x`;
			assert.ok(!redactText(text).includes("CANARY"), redactText(text));
			const err = redactError(new Error(text));
			assert.ok(err instanceof Error && !err.message.includes("CANARY"));
		}
	});
});

describe("review round 22 fail-open variants", () => {
	test("numeric-prefix password with its @ beyond the lookahead is masked", () => {
		const url = `see https://u:123/CANARY ${"a ".repeat(140)}suffix@host.example/x`;
		assert.ok(!redactText(url).includes("CANARY"), redactText(url));
		const out = redactError(new Error(url));
		assert.ok(out instanceof Error);
		assert.ok(!out.message.includes("CANARY"), out.message);
	});

	test("host:port path with no @ on the line stays readable", () => {
		const text = `see https://host:8080/path ${"a ".repeat(140)}end`;
		assert.equal(redactText(text), text);
	});
});

describe("review round 23: unresolved userinfo and quoted query tails", () => {
	for (const d of ["/", "?", "#", "\\"]) {
		test(`user:password with ${JSON.stringify(d)} and no @ is masked whole`, () => {
			const text = `failed: https://u:prefix${d}CANARY`;
			assert.ok(!redactText(text).includes("CANARY"), redactText(text));
			const err = redactError(new Error(text));
			assert.ok(err instanceof Error && !err.message.includes("CANARY"));
		});
	}
	test("query all masks parameters after a closing quote", () => {
		const text = 'failed: https://host/x?q="prefix space"&next=CANARY';
		assert.ok(!redactText(text, { query: "all" }).includes("CANARY"));
		const err = redactError(new Error(text), { query: "all" });
		assert.ok(err instanceof Error && !err.message.includes("CANARY"));
	});
	test("query all masks past an escaped quote", () => {
		const text = 'failed: https://host/x?q="a \\" b CANARY"';
		assert.ok(!redactText(text, { query: "all" }).includes("CANARY"));
	});
});

describe("review round 24: scheme boundaries, string causes", () => {
	test("text before a later scheme stays masked while an @ may follow", () => {
		const text = "https://u:pre@fix CANARY http://suffix@host/x";
		assert.ok(!redactText(text).includes("CANARY"), redactText(text));
		const err = redactError(new Error(text));
		assert.ok(err instanceof Error && !err.message.includes("CANARY"));
	});

	test("query: all masks a scheme-less string cause and aggregate member", () => {
		const leak = "127.0.0.1:59999/x?tok=CANARY";
		const err = redactError(new Error("boom", { cause: leak }), {
			query: "all",
		});
		assert.ok(err instanceof Error);
		assert.ok(!String(err.cause).includes("CANARY"), String(err.cause));
		const agg = redactError(new AggregateError([leak], "agg"), {
			query: "all",
		});
		assert.ok(agg instanceof AggregateError);
		assert.ok(!String(agg.errors).includes("CANARY"), String(agg.errors));
	});

	test("repeated escaped-quote query values are masked", () => {
		const text = 'https://host/x?q=\\"CANARY '.repeat(50);
		assert.ok(!redactText(text, { query: "all" }).includes("CANARY"));
	});
});

describe("review round 25: spaced query candidates, dotted-host password tails", () => {
	for (const text of [
		"HTTP:/ host.example/x?tok=CANARY",
		"https: host.example/x?tok=CANARY",
		"failed // host.example/x?tok=CANARY",
		"failed: https:\thost.example/x#tok=CANARY",
	]) {
		test(`query: all masks ${JSON.stringify(text)}`, () => {
			const out = redactText(text, { query: "all" });
			assert.ok(!out.includes("CANARY"), out);
			const err = redactError(new Error(text), { query: "all" });
			assert.ok(err instanceof Error && !err.message.includes("CANARY"));
		});
	}
	for (const text of [
		"https://u:pre@fix.example CANARY http://suffix@host/x",
		"https://u:pre@fix.example/CANARY http://suffix@host/x",
	]) {
		test(`a dotted host after an @ keeps ${JSON.stringify(text)} masked`, () => {
			const out = redactText(text);
			assert.ok(!out.includes("CANARY"), out);
			const err = redactError(new Error(text));
			assert.ok(err instanceof Error && !err.message.includes("CANARY"));
		});
	}
});

describe("redactRequestUrl: fragment '@' and encoded escape bytes", () => {
	for (const input of [
		"http://host.example/v2#ignored@CANARYfrag",
		"http://u:p#CANARY@host.example/x",
		"https://host.example/x?to\u001b Fken=CANARY",
		"https://host.example/x?to%1B%20Fken=CANARY",
		"https://host.example/x?to\u001b[%3C1mken=CANARY",
		"https://host.example/x?to%1B[%3C1%20mken=CANARY",
		"https://host.example/x?to%1B7ken=CANARY",
		"https://host.example/x?to\u001b7ken=CANARY",
		"https://host.example/x?to%1B8ken=CANARY",
		"https://host.example/x?to%1B[%3C1^ken=CANARY",
		"https://host.example/x?to%1B[%3C1_ken=CANARY",
		"https://host.example/x?to\u001b[1^ken=CANARY",
		"https://host.example/x?to%1BPpayload%1B%5Cken=CANARY",
		"https://host.example/x?to%1B%5Epayload%07ken=CANARY",
		"https://host.example/x?to%1B%50payload%1B%5Cken=CANARY",
		"https://host.example/x?to%1B%58payload%07ken=CANARY",
		"https://host.example/x?to%1B%5fpayload%07ken=CANARY",
		"https://host.example/x?to%1bXpayload%07ken=CANARY",
		"https://host.example/x?to\u001bPpayload\u001b\\ken=CANARY",
		"http://user:CANARY#x?token=a@host.example/v2",
		"http://user:CAN#ARY?token=a@host.example/v2",
	]) {
		test(JSON.stringify(input), () => {
			const out = redactRequestUrl(input);
			assert.ok(!out.includes("CANARY"), out);
		});
	}
});

describe("redactRequestUrl: structural redaction", () => {
	test("userinfo replaced, ordinary query values kept, fragment dropped", () => {
		assert.equal(
			redactRequestUrl("https://u:pw@host.example/a?page=2&q=x#frag"),
			"https://***@host.example/a?page=2&q=x",
		);
	});
	test("a fragment never survives, with or without a query", () => {
		for (const input of [
			"https://host.example/x#CANARY",
			"https://host.example/x?a=1#CANARY",
			"https://host.example/x#a@CANARY",
			"https://host.example/x#%1B[31mCANARY",
			"/v2/x#CANARY",
		]) {
			const out = redactRequestUrl(input);
			assert.ok(!out.includes("CANARY") && !out.includes("#"), out);
		}
	});
	test("a key that does not decode to printable ASCII masks the whole query", () => {
		for (const input of [
			"https://host.example/x?to%1B%20Fken=CANARY",
			"https://host.example/x?to%C2%9Bken=CANARY",
			"https://host.example/x?to%E2%80%AEken=CANARY",
			"https://host.example/x?bad%ZZ=CANARY",
			"https://host.example/x?CANARY",
		]) {
			assert.equal(
				redactRequestUrl(input),
				"https://host.example/x?<redacted>",
				input,
			);
		}
	});
	test("encoded authority credentials never reach the output", () => {
		for (const input of [
			"https://user%3ACANARYpw%40host.example/v2",
			"https://user%253ACANARYpw%2540host.example/v2",
			"https://CANARY%40host.example/v2",
			"//user%3ACANARY%40host.example/v2",
			"user%3ACANARY%40host.example/v2",
		]) {
			assert.ok(!redactRequestUrl(input).includes("CANARY"), input);
		}
		assert.equal(redactRequestUrl("/a%40b/v2"), "/a%40b/v2");
	});
	test("a decoded control inside a parameter name fails closed", () => {
		for (const ctl of ["%09", "%0A", "%0D", "%2509"]) {
			const input = `https://host.example/api;to${ctl}ken=prefix/CANARYtail/v2`;
			assert.ok(!redactRequestUrl(input).includes("CANARY"), input);
		}
	});
	test("raw control characters are stripped and never printed", () => {
		const out = redactRequestUrl(
			"https://host.example/\u001b]0;title\u0007x?a\u0007=CANARY",
		);
		assert.ok(
			![...out].some(
				(ch) =>
					ch.charCodeAt(0) < 0x20 ||
					(ch.charCodeAt(0) >= 0x7f && ch.charCodeAt(0) <= 0x9f),
			),
			out,
		);
		assert.ok(!out.includes("CANARY"), out);
	});
	test("a root-relative path keeps its path and masks only secret values", () => {
		assert.equal(redactRequestUrl("/v2"), "/v2");
		assert.equal(redactRequestUrl("/api;token=a b?x=1"), "/api;token=***?x=1");
	});
	test("a secret assignment inside userinfo does not hide the '@' boundary", () => {
		for (const url of [
			"http://user:token=12345@host.example/operate",
			"http://user:password=12345@host.example/operate",
		]) {
			const out = redactRequestUrl(url);
			assert.ok(!out.includes("12345"), out);
		}
	});
	test("secret names ending in other punctuation are still masked", () => {
		for (const url of [
			"https://host.example;token$=canarysecret/v2",
			"/a;token$=first/canarytail",
			"https://host.example/a;secret^=canarysecret/x",
		]) {
			const out = redactRequestUrl(url);
			assert.ok(!out.includes("canary"), out);
		}
	});
});

describe("redactRequestUrl: whole parameter names (PR 1644 review)", () => {
	for (const name of [
		"token%2Fname",
		"token,part",
		"token%20x",
		"token x",
		"token%252Fname",
		"x%2Ctoken",
		"to%zzken",
	]) {
		test(`a secret value after ${JSON.stringify(name)} is masked to the next boundary`, () => {
			const out = redactRequestUrl(
				`https://host.example/api;${name}=prefix/CANARYtail/v2?page=2`,
			);
			assert.ok(!out.includes("CANARY"), out);
			assert.ok(out.endsWith("?page=2"), out);
		});
	}
	test("ordinary parameters stay readable", () => {
		assert.equal(
			redactRequestUrl(
				"http://localhost/api/v2/clusters/usage-metrics?id=c1&start=1&end=2",
			),
			"http://localhost/api/v2/clusters/usage-metrics?id=c1&start=1&end=2",
		);
		assert.equal(
			redactRequestUrl("https://host.example/a;v=1/b?token=x&page=2"),
			"https://host.example/a;v=1/b?token=***&page=2",
		);
	});
});

describe("redactRequestUrl: percent-encoded assignments", () => {
	test("encoded keys, separators and double encoding are masked", () => {
		for (const url of [
			"https://token%3Dcanarysecret.example.com/v2",
			"https://%74oken=canarysecret.example.com/v2",
			"https://host.example/password%3Dcanarysecret",
			"https://host.example/%70assword%3acanarysecret",
			"https://token%253Dcanarysecret.example.com/v2",
			"https://%2574oken%253Dcanarysecret.example.com/v2",
			"https://user%3Apw@host.example/pass%77ord%3Dcanarysecret",
			"/v2/secret%3Dcanarysecret",
		]) {
			const out = redactRequestUrl(url);
			assert.ok(!out.includes("canary"), `${url} -> ${out}`);
		}
	});
	test("a malformed escape in an assignment name fails closed", () => {
		for (const url of [
			"https://to%zzken=canarysecret.example.com/v2",
			"https://host.example/a%=canarysecret",
		]) {
			const out = redactRequestUrl(url);
			assert.ok(!out.includes("canary"), `${url} -> ${out}`);
		}
	});
	test("plain encoded paths stay readable", () => {
		assert.equal(
			redactRequestUrl("https://host.example/v2/a%20b"),
			"https://host.example/v2/a%20b",
		);
	});
});
