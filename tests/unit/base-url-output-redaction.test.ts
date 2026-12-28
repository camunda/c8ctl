/**
 * The base URL's user info, query, path parameters and fragment must not
 * reach the output of the `use profile` picker, `open`,
 * `cluster-api refresh --from-cluster` or a `--dry-run` request preview:
 * they show only scheme, host and path (`displayRequestUrl`).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { displayRequestUrl, HIDDEN_URL } from "../../src/core/index.ts";
import { profilePickerDescription } from "../../src/utils/index.ts";
import { c8WithOptions } from "../utils/cli.ts";

const SECRET = "CANARYpw1448";
const QUERY_SECRET = "CANARYqs1448";

async function run(baseUrl: string, ...args: string[]) {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-redact-1448-"));
	try {
		const r = await c8WithOptions(
			{
				env: {
					C8CTL_DATA_DIR: dir,
					CAMUNDA_BASE_URL: baseUrl,
					CAMUNDA_AUTH_STRATEGY: "NONE",
				},
			},
			...args,
		);
		return { ...r, all: r.stdout + r.stderr };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function assertClean(out: string) {
	assert.ok(!out.includes(SECRET), out);
	assert.ok(!out.includes(QUERY_SECRET), out);
	assert.ok(!out.includes("\x1b"), out);
}

describe("displayRequestUrl", () => {
	const shown: [string, string][] = [
		["http://host:8080/v2", "http://host:8080/v2"],
		["https://host/v2/x?page=2&token=s#frag", "https://host/v2/x"],
		["https://u:pw@host:443/v2", "https://host/v2"],
		["https://u@host/v2", "https://host/v2"],
		["http://host/v2/a;jsessionid=s/b;x/c", "http://host/v2/a/b/c"],
		["http://host/v2/a%3Bjsessionid=s/b%253Bx", "http://host/v2/a/b"],
		["/v2/widgets/5?reset=true", "/v2/widgets/5"],
		["http://HOST.example/v2/", "http://host.example/v2/"],
		["http://[::1]:9/v2", "http://[::1]:9/v2"],
		// An id the client encoded (`alice@example.com`) is part of the path.
		["http://host/v2/users/a%40b.c", "http://host/v2/users/a%40b.c"],
	];
	for (const [input, expected] of shown) {
		test(`shows ${expected}`, () => {
			assert.equal(displayRequestUrl(input), expected);
		});
	}
	const hidden = [
		"not a url",
		"",
		"host.example/v2?token=s",
		"//u:pw@host/v2",
		"https://u:pw/x@host/v2",
		"http://u:123/pw@host/v2",
		// A `?` or `#` before the `@` moves the password into the port.
		"http://user:12345?x@host.example/v2",
		"http://user:12345#@host.example/v2",
		"http://user:12345?@host.example/v2",
		// A re-serialized query turns that `@` into `%40`.
		"http://user:6402?truncateValues=true&%40host.example/v2",
		"http://host/v2?x=%40",
		"mailto:a@b",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"https://exa mple.com/?x=1",
		"https://prod.\x1b[31mexample/v2",
	];
	for (const input of hidden) {
		test(`hides ${JSON.stringify(input)}`, () => {
			assert.equal(displayRequestUrl(input), HIDDEN_URL);
		});
	}
	test("a control character in the path cannot reach the terminal", () => {
		const out = displayRequestUrl("http://host/v2/\x1b[31mx");
		assert.ok(!out.includes("\x1b"), out);
	});
});

describe("use profile picker description", () => {
	test("redacts userinfo, query and fragment", () => {
		const d = profilePickerDescription(
			`https://admin:${SECRET}@prod.example/v2?token=${QUERY_SECRET}#${QUERY_SECRET}`,
			false,
		);
		assertClean(d);
		assert.equal(d, "https://prod.example/v2");
	});
	test("a control sequence in the host hides the URL", () => {
		const d = profilePickerDescription(
			`https://admin:${SECRET}@prod.\x1b[31mexample/v2`,
			true,
		);
		assertClean(d);
		assert.equal(d, `${HIDDEN_URL} (Modeler)`);
	});
	test("an unparseable URL and a missing URL", () => {
		assert.equal(
			profilePickerDescription(`https://admin:${SECRET}/x@h/v2`, false),
			HIDDEN_URL,
		);
		assert.equal(profilePickerDescription(undefined, false), "(no URL)");
	});
});

describe("open", () => {
	for (const json of [false, true]) {
		const mode = json ? ["--json"] : [];
		test(`--dry-run URL (${json ? "json" : "text"})`, async () => {
			const r = await run(
				`http://user:${SECRET}@host.example/v2`,
				"open",
				"operate",
				"--dry-run",
				...mode,
			);
			assertClean(r.all);
			assert.match(r.all, /http:\/\/host\.example\/operate/);
		});
		test(`cannot-derive error (${json ? "json" : "text"})`, async () => {
			const r = await run(
				`http://user:${SECRET}@host.example/api?token=${QUERY_SECRET}`,
				"open",
				"operate",
				...mode,
			);
			assert.notEqual(r.status, 0);
			assertClean(r.all);
			assert.match(r.all, /http:\/\/host\.example\/api\b/);
		});
	}
});

describe("cluster-api refresh --from-cluster", () => {
	for (const json of [false, true]) {
		test(`unparseable REST address (${json ? "json" : "text"})`, async () => {
			const r = await run(
				`http://user:${SECRET}/x@127.0.0.1:59999/v2`,
				"cluster-api",
				"refresh",
				"--from-cluster",
				...(json ? ["--json"] : []),
			);
			assert.notEqual(r.status, 0);
			assertClean(r.all);
			assert.match(r.all, /no valid REST address/);
		});
	}
});

describe("--dry-run request previews", () => {
	test("userinfo and a query token", async () => {
		const r = await run(
			`http://user:${SECRET}@127.0.0.1:59999/v2?token=${QUERY_SECRET}`,
			"create",
			"process-instance",
			"--id",
			"p",
			"--dry-run",
		);
		assertClean(r.all);
		assert.match(r.all, /"url": "http:\/\/127\.0\.0\.1:59999\/v2"/);
	});
	test("a registry pass-through command", async () => {
		const r = await run(
			`http://user:${SECRET}@127.0.0.1:59999/v2`,
			"get",
			"incident",
			"123",
			"--dry-run",
		);
		assertClean(r.all);
		assert.match(
			r.all,
			/"url": "http:\/\/127\.0\.0\.1:59999\/v2\/incidents\/123"/,
		);
	});
	test("a URL fragment is not shown", async () => {
		const r = await run(
			`http://127.0.0.1:59999/v2#${QUERY_SECRET}`,
			"create",
			"process-instance",
			"--id",
			"p",
			"--dry-run",
		);
		assertClean(r.all);
	});
	test("an escape inside a parameter name, multi-request preview", async () => {
		const r = await run(
			`http://127.0.0.1:59999/v2?to\x1b[31mken=${QUERY_SECRET}#${SECRET}`,
			"run",
			"tests/fixtures/simple.bpmn",
			"--dry-run",
		);
		assertClean(r.all);
		assert.ok(!r.all.includes("%1B"), r.all);
	});
	test("a password behind a `?` with a query the preview adds", async () => {
		const r = await run(
			"http://user:64021?@host.example/v2",
			"search",
			"cluster-variables",
			"--dry-run",
		);
		assert.ok(!r.all.includes("64021"), r.all);
		assert.match(r.all, /<URL not shown>/);
	});
	for (const json of [false, true]) {
		test(`feel evaluate on the cluster (${json ? "json" : "text"})`, async () => {
			const r = await run(
				`http://user:${SECRET}@127.0.0.1:59999/v2?token=${QUERY_SECRET}`,
				"feel",
				"evaluate",
				"1 + 2",
				"--engine",
				"cluster",
				"--dry-run",
				...(json ? ["--json"] : []),
			);
			assertClean(r.all);
			assert.match(r.all, /POST http:\/\/127\.0\.0\.1:59999\/v2/);
		});
	}
});
