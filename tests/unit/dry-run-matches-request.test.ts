/**
 * Defect class: a `--dry-run` preview that disagrees with the request the
 * command really sends.
 *
 * The preview is the user's only way to see what a command will do before it
 * mutates a cluster, so its method and URL must be exactly the request the
 * command then sends. Each case runs the CLI twice against a local capturing
 * HTTP server: once with `--dry-run`, which must send nothing, and once for
 * real. The first request the server records must match the preview's
 * method and URL. The preview shows the URL without its query, path
 * parameters or fragment (`displayRequestUrl`), so the sent URL is compared
 * in that form.
 *
 * Covering every command (including every assign/unassign target) catches a
 * hand-written preview that drifts from the operation the handler calls.
 */

import assert from "node:assert";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { displayRequestUrl } from "../../src/core/index.ts";
import { c8WithEnv, parseJson } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

interface CapturedRequest {
	method: string;
	url: string;
}

const requests: CapturedRequest[] = [];
let server: Server;
let baseUrl = "";

before(async () => {
	server = createServer((req, res) => {
		requests.push({ method: req.method ?? "", url: req.url ?? "" });
		// A 500 stops every command after its first request: no retries on the
		// mutation path matter here, only the first request is compared.
		res.statusCode = 500;
		res.setHeader("content-type", "application/problem+json");
		res.end(
			JSON.stringify({ title: "stop", status: 500, detail: "capture only" }),
		);
	});
	const port = await listenOnLoopback(server);
	baseUrl = `http://127.0.0.1:${port}/v2`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

function env(extra: Record<string, string> = {}): Record<string, string> {
	return {
		CAMUNDA_BASE_URL: baseUrl,
		// Inherited credentials would make the real-command phase fetch an
		// OAuth token from an external server before reaching the capture.
		CAMUNDA_AUTH_STRATEGY: "NONE",
		...extra,
		// The SDK retries a 500; one attempt is enough to capture the request.
		CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: "1",
	};
}

const ASSIGN_COMBOS: ReadonlyArray<[string, string, string]> = [
	["role", "user", "alice"],
	["role", "group", "ops"],
	["role", "tenant", "t1"],
	["role", "mapping-rule", "mr1"],
	["user", "group", "ops"],
	["user", "tenant", "t1"],
	["group", "tenant", "t1"],
	["mapping-rule", "group", "ops"],
	["mapping-rule", "tenant", "t1"],
];

const CASES: ReadonlyArray<readonly string[]> = [
	...ASSIGN_COMBOS.map(([resource, target, value]) => [
		"assign",
		resource,
		"the-id",
		`--to-${target}`,
		value,
	]),
	...ASSIGN_COMBOS.map(([resource, target, value]) => [
		"unassign",
		resource,
		"the-id",
		`--from-${target}`,
		value,
	]),
	["publish", "message", "order-created", "--correlationKey", "k1"],
	["correlate", "message", "order-created", "--correlationKey", "k1"],
	["get", "topology"],
	["list", "secrets"],
	["list", "process-instances"],
	["get", "process-instance", "2251799813685249"],
	["cancel", "process-instance", "2251799813685249"],
	["suspend", "process-instance", "2251799813685249"],
	["resume", "process-instance", "2251799813685249"],
	["create", "process-instance", "--id", "order-process"],
	["list", "process-definitions"],
	["get", "process-definition", "2251799813685249"],
	["get", "process-definition", "2251799813685249", "--xml"],
	["list", "user-tasks"],
	["complete", "user-task", "2251799813685249"],
	["list", "incidents"],
	["get", "incident", "2251799813685249"],
	["resolve", "incident", "2251799813685249"],
	["list", "jobs"],
	["activate", "jobs", "payment"],
	["complete", "job", "2251799813685249"],
	["fail", "job", "2251799813685249"],
	["set", "variable", "2251799813685249", "--variables", '{"a":1}'],
	["search", "process-definitions"],
	["search", "process-instances"],
	["search", "user-tasks"],
	["search", "incidents"],
	["search", "jobs"],
	["search", "variables"],
	["get", "form", "--userTask", "2251799813685249"],
	["get", "form", "--processDefinition", "2251799813685249"],
	...[
		"users",
		"roles",
		"groups",
		"tenants",
		"mapping-rules",
		"authorizations",
	].map((r) => ["list", r]),
	["get", "user", "alice"],
	["get", "role", "admin"],
	["get", "group", "ops"],
	["get", "tenant", "t1"],
	["get", "mapping-rule", "mr1"],
	["get", "authorization", "2251799813685249"],
	["delete", "user", "alice"],
	["delete", "role", "admin"],
	["delete", "group", "ops"],
	["delete", "tenant", "t1"],
	["delete", "mapping-rule", "mr1"],
	["delete", "authorization", "2251799813685249"],
	["search", "element-instances"],
	["search", "message-subscriptions"],
	[
		"search",
		"incidents",
		"--processInstanceKey",
		"2251799813685249",
		"--includeCalled",
	],
	["list", "cluster-variables"],
	["search", "cluster-variables", "--name", "DB_*"],
	["get", "cluster-variable", "MY_VAR"],
	["get", "cluster-variable", "MY_VAR", "--tenantId", "acme"],
	["create", "cluster-variable", "MY_VAR", "--value", '{"a":1}'],
	[
		"create",
		"cluster-variable",
		"MY_VAR",
		"--value",
		'{"a":1}',
		"--tenantId",
		"acme",
	],
	["update", "cluster-variable", "MY_VAR", "--value", '{"a":1}'],
	["delete", "cluster-variable", "MY_VAR"],
	["delete", "cluster-variable", "MY_VAR", "--tenantId", "acme"],
	["search", "authorizations", "--own"],
];

async function assertPreviewMatchesRequest(
	argv: readonly string[],
	extraEnv: () => Record<string, string> = () => ({}),
): Promise<void> {
	requests.length = 0;
	const dry = await c8WithEnv(env(extraEnv()), ...argv, "--dry-run");
	assert.strictEqual(dry.status, 0, `dry-run stderr: ${dry.stderr}`);
	assert.strictEqual(requests.length, 0, "--dry-run must send nothing");
	const preview = parseJson(dry);

	await c8WithEnv(env(extraEnv()), ...argv);
	assert.ok(
		requests.length > 0,
		`the command sent no request; preview was ${JSON.stringify(preview)}`,
	);
	const [sent] = requests;
	assert.deepStrictEqual(
		{ method: preview.method, url: preview.url },
		{
			method: sent.method,
			url: displayRequestUrl(`${new URL(baseUrl).origin}${sent.url}`),
		},
	);
}

describe("Defect class: --dry-run preview matches the request actually sent", () => {
	for (const argv of CASES) {
		test(argv.join(" "), () => assertPreviewMatchesRequest(argv));
	}
});

describe("--dry-run preview honours CAMUNDA_REST_ADDRESS_EXACT from the environment", () => {
	// An exact base without /v2: the SDK must not append it, and neither may
	// the preview.
	const exactEnv = () => ({
		CAMUNDA_BASE_URL: `${new URL(baseUrl).origin}/api`,
		CAMUNDA_REST_ADDRESS_EXACT: "true",
	});
	for (const argv of [
		["get", "topology"],
		["get", "user", "alice"],
		["delete", "role", "admin"],
	]) {
		test(argv.join(" "), () => assertPreviewMatchesRequest(argv, exactEnv));
	}
});
