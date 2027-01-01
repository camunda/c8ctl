/**
 * Behaviour tests: in JSON mode, the key of what a command created is on
 * stdout, and stdout is a single JSON document.
 *
 * The key is data. A script that discards stderr must not lose it: it would
 * take a successful create for a failed one, and a retry creates a duplicate.
 * A command that also prints its result as data must not add a second
 * document, which would break `JSON.parse` and `jq` filters on its output.
 */

import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const DEPLOYMENT_KEY = "2251799813685201";
const DEFINITION_KEY = "2251799813685202";
const INSTANCE_KEY = "2251799813685203";
const BATCH_KEY = "2251799813685204";

const BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="http://example.com">
  <process id="main" isExecutable="true"><startEvent id="s"/></process>
</definitions>`;

const TOPOLOGY = {
	brokers: [],
	clusterSize: 1,
	partitionsCount: 1,
	replicationFactor: 1,
	gatewayVersion: "8.8.0",
	lastCompletedChangeId: "-1",
};

const DEPLOYED = {
	deploymentKey: DEPLOYMENT_KEY,
	tenantId: "<default>",
	deployments: [
		{
			processDefinition: {
				processDefinitionId: "main",
				processDefinitionVersion: 1,
				resourceName: "main.bpmn",
				tenantId: "<default>",
				processDefinitionKey: DEFINITION_KEY,
			},
			decisionDefinition: null,
			decisionRequirements: null,
			form: null,
			resource: null,
		},
	],
};

const CREATED = {
	processDefinitionKey: DEFINITION_KEY,
	processDefinitionId: "main",
	processDefinitionVersion: 1,
	processInstanceKey: INSTANCE_KEY,
	tenantId: "<default>",
	variables: {},
	tags: [],
};

/** The stub cluster's answer to `path`, or undefined when it has none. */
function answerTo(path: string): unknown {
	if (path.endsWith("/topology")) return TOPOLOGY;
	if (path.endsWith("/deployments")) return DEPLOYED;
	if (path.endsWith("/process-instances")) return CREATED;
	if (path.endsWith("/process-instances/migration")) {
		return {
			batchOperationKey: BATCH_KEY,
			batchOperationType: "MIGRATE_PROCESS_INSTANCE",
		};
	}
	if (path.endsWith("/process-instances/modification")) {
		return {
			batchOperationKey: BATCH_KEY,
			batchOperationType: "MODIFY_PROCESS_INSTANCE",
		};
	}
	return undefined;
}

describe("JSON mode: a created key is on stdout, in one JSON document", () => {
	let server: Server;
	let baseUrl: string;
	let dir: string;
	let bpmn: string;

	before(async () => {
		dir = mkdtempSync(join(tmpdir(), "c8ctl-json-key-"));
		bpmn = join(dir, "main.bpmn");
		writeFileSync(bpmn, BPMN);
		server = createServer((req, res) => {
			req.resume();
			req.on("end", () => {
				const answer = answerTo(req.url ?? "");
				res.writeHead(answer === undefined ? 404 : 200, {
					"content-type": "application/json",
				});
				res.end(JSON.stringify(answer ?? { title: "NOT_FOUND", status: 404 }));
			});
		});
		baseUrl = `http://127.0.0.1:${await listenOnLoopback(server)}/v2`;
	});

	after(async () => {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
		rmSync(dir, { recursive: true, force: true });
	});

	const run = (...args: string[]) =>
		c8WithEnv(
			{ C8CTL_DATA_DIR: join(dir, "data"), CAMUNDA_BASE_URL: baseUrl },
			...args,
			"--json",
		);

	const cases: readonly {
		name: string;
		args: () => string[];
		key: string;
	}[] = [
		{
			name: "create pi",
			args: () => ["create", "pi", "--id", "main"],
			key: INSTANCE_KEY,
		},
		{
			name: "create pi --awaitCompletion",
			args: () => ["create", "pi", "--id", "main", "--awaitCompletion"],
			key: INSTANCE_KEY,
		},
		{
			name: "await pi",
			args: () => ["await", "pi", "--id", "main"],
			key: INSTANCE_KEY,
		},
		{
			name: "run",
			args: () => ["run", bpmn],
			key: INSTANCE_KEY,
		},
		{
			name: "deploy",
			args: () => ["deploy", bpmn],
			key: DEFINITION_KEY,
		},
		{
			name: "migrate pi (batch)",
			args: () => [
				"migrate",
				"pi",
				"--processDefinitionKey",
				"11111",
				"--targetProcessDefinitionKey",
				"67890",
				"--map",
				"Task_A=Task_A2",
			],
			key: BATCH_KEY,
		},
		{
			name: "modify pi (batch)",
			args: () => [
				"modify",
				"pi",
				"--processDefinitionKey",
				"11111",
				"--move",
				"Task_A=Task_B",
			],
			key: BATCH_KEY,
		},
	];

	for (const { name, args, key } of cases) {
		for (const quiet of [[], ["--quiet"]]) {
			test([name, ...quiet].join(" "), async () => {
				const result = await run(...args(), ...quiet);
				assert.strictEqual(result.status, 0, result.stderr);
				assert.notStrictEqual(
					result.stdout.trim(),
					"",
					`stdout is empty; stderr: ${result.stderr}`,
				);
				// Throws when stdout holds more than one document.
				const document = JSON.stringify(JSON.parse(result.stdout));
				assert.ok(document.includes(`"${key}"`), document);
			});
		}
	}

	const created = {
		status: "success",
		message: "Process instance created",
		key: INSTANCE_KEY,
	};
	const fieldCases = [
		{ fields: "key", expected: { key: INSTANCE_KEY } },
		{ fields: "KEY", expected: { key: INSTANCE_KEY } },
		{ fields: "status", expected: { status: "success" } },
		// Never `{}`: a script would take the create for failed and retry it.
		{ fields: "processInstanceKey", expected: created },
		{ fields: "status.detail", expected: created },
		{ fields: "sta.tus", expected: created },
	];
	for (const { name, args } of cases.filter(({ name }) =>
		["create pi", "run"].includes(name),
	)) {
		for (const { fields, expected } of fieldCases) {
			test(`${name} --fields ${fields}`, async () => {
				const result = await run(...args(), "--fields", fields);
				assert.strictEqual(result.status, 0, result.stderr);
				assert.deepStrictEqual(JSON.parse(result.stdout), expected);
				if (name === "run") {
					// The deployment's record (dataFollows) stays whole on stderr.
					assert.match(
						result.stderr,
						new RegExp(
							`"status":"success","message":"Deployment successful","key":"${DEPLOYMENT_KEY}"`,
						),
					);
				}
			});
		}
	}

	test("create pi --awaitCompletion --fields filters the result, not the record on stderr", async () => {
		const result = await run(
			"create",
			"pi",
			"--id",
			"main",
			"--awaitCompletion",
			"--fields",
			"processInstanceKey",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(JSON.parse(result.stdout), {
			processInstanceKey: INSTANCE_KEY,
		});
		assert.match(
			result.stderr,
			new RegExp(
				`"status":"success","message":"Process instance completed","key":"${INSTANCE_KEY}"`,
			),
		);
	});

	test("deploy keeps its confirmation, with the deployment key, on stderr", async () => {
		const result = await run("deploy", bpmn);
		assert.match(
			result.stderr,
			new RegExp(`"Deployment successful","key":"${DEPLOYMENT_KEY}"`),
		);
	});

	test("a confirmation without a key stays on stderr", async () => {
		const result = await run("use", "profile", "--none");
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.stdout, "");
		assert.match(result.stderr, /"status":"success"/);
	});
});
