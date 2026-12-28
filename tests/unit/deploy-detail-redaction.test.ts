/**
 * A deployment rejection detail without credentials prints in full.
 * The redactor once matched from the first URL to the last `@` anywhere in
 * the text, so a docs URL on one line and an e-mail address on a later line
 * cut every `ERROR:` line after the URL, in text, `--json` and `--verbose`.
 * Only a credential-bearing URL is masked, and terminal control sequences
 * are stripped before redaction.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { redactText } from "../../src/core/index.ts";
import { c8WithOptions } from "../utils/cli.ts";

const BPMN = join(import.meta.dirname, "..", "fixtures", "simple.bpmn");
const SECRET = "CANARYpw42";

const DETAIL = [
	"Command 'CREATE' rejected with code 'INVALID_ARGUMENT': Expected to deploy new resources, but encountered the following errors:",
	"'order.bpmn': - Element: Task_Call (see https://docs.camunda.io/docs/components/modeler/bpmn/service-tasks/)",
	"    - ERROR: Missing job type",
	"'order.bpmn': - Element: Task_Mail",
	"    - ERROR: FEEL expression failed: invalid recipient ops@example.com",
].join("\n");

describe("redactText keeps a rejection detail without credentials", () => {
	test("URL on one line, `@` on a later line: unchanged", () => {
		assert.equal(redactText(DETAIL), DETAIL);
	});

	test("a credential URL in the same detail is still masked", () => {
		const out = redactText(
			`${DETAIL}\n    - ERROR: connector https://u:${SECRET}@host/x failed`,
		);
		assert.ok(!out.includes(SECRET), out);
		assert.equal(
			out,
			`${DETAIL}\n    - ERROR: connector https://***@host/x failed`,
		);
	});

	test("control sequences are stripped before redacting", () => {
		const out = redactText(
			`see https://docs.example.com/x\x1b[2K\n - ERROR: mail ops@example.com\x1b]0;t\x07`,
		);
		assert.ok(!out.includes("\x1b"), JSON.stringify(out));
		assert.ok(!out.includes("\x07"), JSON.stringify(out));
		assert.equal(
			out,
			"see https://docs.example.com/x\n - ERROR: mail ops@example.com",
		);
		// An `@` inside a discarded terminal title must not make the
		// credential-free URL before it look like `user@host`.
		const titled = redactText(
			"see https://docs.example.com/x\x1b]0;me@evil\x07 for details",
		);
		assert.equal(titled, "see https://docs.example.com/x for details");
		// A control sequence cannot hide a credential from the redactor.
		const hidden = redactText(`https://u:${SECRET}\x1b[0m@host/x`);
		assert.ok(!hidden.includes(SECRET), JSON.stringify(hidden));
	});
});

describe("deploy prints a rejection detail without credentials in full", () => {
	let server: Server;
	let port = 0;
	let dir = "";
	let requests: {
		method?: string;
		url?: string;
		type?: string;
		body: string;
	}[] = [];
	before(async () => {
		dir = mkdtempSync(join(tmpdir(), "c8ctl-deploy-detail-redaction-"));
		server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			requests.push({
				method: req.method,
				url: req.url,
				type: req.headers["content-type"],
				body: Buffer.concat(chunks).toString("utf8"),
			});
			res.writeHead(400, { "content-type": "application/problem+json" });
			res.end(
				JSON.stringify({
					type: "about:blank",
					title: "INVALID_ARGUMENT",
					status: 400,
					detail: DETAIL,
				}),
			);
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const address = server.address();
		assert.ok(address && typeof address === "object");
		port = address.port;
	});
	after(async () => {
		await new Promise<void>((r) => server.close(() => r()));
		rmSync(dir, { recursive: true, force: true });
	});

	for (const mode of ["text", "--json", "--verbose"]) {
		test(mode, async () => {
			requests = [];
			const result = await c8WithOptions(
				{
					env: {
						C8CTL_DATA_DIR: dir,
						C8CTL_OUTPUT_MODE: "text",
						CAMUNDA_BASE_URL: `http://127.0.0.1:${port}/v2`,
						CAMUNDA_AUTH_STRATEGY: "NONE",
						// Reach the local mock server directly, never via a proxy.
						HTTP_PROXY: undefined,
						HTTPS_PROXY: undefined,
						ALL_PROXY: undefined,
						http_proxy: undefined,
						https_proxy: undefined,
						all_proxy: undefined,
						NO_PROXY: "127.0.0.1,localhost",
						no_proxy: "127.0.0.1,localhost",
					},
				},
				"deploy",
				BPMN,
				"--force",
				...(mode === "text" ? [] : [mode]),
			);
			const out = result.stdout + result.stderr;
			// The child must exit on its own with a failure, not be killed.
			assert.equal(result.timedOut, false, out);
			assert.equal(result.signal, null, out);
			assert.equal(typeof result.status, "number", out);
			assert.notEqual(result.status, 0, out);
			// The rejection detail must be present before redaction is judged.
			assert.match(out, /Missing job type/);
			assert.ok(!out.includes("(redacted URL)"), out);
			assert.match(out, /ERROR: Missing job type/);
			assert.match(out, /invalid recipient ops@example\.com/);
			assert.match(out, /service-tasks\//);
			// The CLI sent the deployment: a multipart POST carrying the BPMN.
			const deploys = requests.filter((r) => r.method === "POST");
			assert.equal(deploys.length, 1, JSON.stringify(requests));
			const [deploy] = deploys;
			assert.equal(deploy.url, "/v2/deployments");
			assert.match(deploy.type ?? "", /^multipart\/form-data; *boundary=/);
			assert.match(deploy.body, /filename="simple\.bpmn"/);
			assert.ok(
				deploy.body.includes(readFileSync(BPMN, "utf8").trim()),
				deploy.body,
			);
			if (mode === "text") {
				// The rejection lines are errors: on stderr, never on stdout.
				assert.match(result.stderr, /ERROR: Missing job type/);
				assert.match(result.stderr, /invalid recipient ops@example\.com/);
				assert.ok(!result.stdout.includes("ERROR:"), result.stdout);
			}
			if (mode === "--json") {
				// The structured error record carries the full, unformatted detail.
				const records = result.stderr
					.split("\n")
					.filter((line) => line.trim().startsWith("{"))
					.map((line) => JSON.parse(line));
				const error = records.find((r) => r.status === "error");
				assert.ok(error, result.stderr);
				assert.equal(error.problem?.detail, DETAIL);
			}
			if (mode === "--verbose") {
				// The verbose path rethrows: full, unformatted detail and a stack.
				// Windows writes the uncaught error with CRLF line endings.
				const stderr = result.stderr.replace(/\r\n/g, "\n");
				assert.ok(stderr.includes(DETAIL), result.stderr);
				assert.match(result.stderr, /^\s+at /m);
			}
		});
	}
});
