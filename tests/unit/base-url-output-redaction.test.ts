/**
 * The base URL's password, query and fragment must not reach the output of
 * the `use profile` picker, `open`, `cluster-api refresh --from-cluster` or
 * a `--dry-run` request preview.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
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

describe("use profile picker description", () => {
	test("redacts userinfo, query and fragment", () => {
		const d = profilePickerDescription(
			`https://admin:${SECRET}@prod.example/v2?token=${QUERY_SECRET}#${QUERY_SECRET}`,
			false,
		);
		assertClean(d);
		assert.equal(d, "https://***@prod.example/v2?<redacted>");
	});
	test("strips control sequences before redacting", () => {
		const d = profilePickerDescription(
			`https://admin:${SECRET}@prod.\x1b[31mexample/v2`,
			true,
		);
		assertClean(d);
		assert.equal(d, "https://***@prod.example/v2 (Modeler)");
	});
	test("an unparseable URL and a missing URL", () => {
		assert.equal(
			profilePickerDescription(`https://admin:${SECRET}/x@h/v2`, false),
			"(invalid URL)",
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
			assert.match(r.all, /http:\/\/\*\*\*@host\.example\/operate/);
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
			assert.match(r.all, /\*\*\*@host\.example/);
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
		assert.match(r.all, /"url": "http:\/\/\*\*\*@127\.0\.0\.1:59999\/v2/);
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
		assert.match(r.all, /\*\*\*@127\.0\.0\.1/);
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
});
