/**
 * Contract tests for the embedding API, `@camunda8/cli/internal`.
 *
 * Hosts such as Desktop Modeler load this entry point instead of
 * spawning the CLI, so these tests use it exactly as such a host does:
 * `require()` from CommonJS, an explicit `C8ctlContext`, and no CLI
 * runtime. The CLI's own runtime state is poisoned and the host's
 * environment carries bogus `CAMUNDA_*` settings, so a service that
 * reads either fails here.
 */

import assert from "node:assert";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type * as InternalApi from "../../src/internal/index.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const require = createRequire(import.meta.url);

const PROCESS_ID = "embedded-process";

const BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="Definitions_1">
  <bpmn:process id="${PROCESS_ID}" isExecutable="true" />
</bpmn:definitions>
`;

interface FakeCluster {
	baseUrl: string;
	requests: {
		method: string;
		url: string;
		headers: IncomingHttpHeaders;
		body: string;
	}[];
	/** Answer the next deployment with this RFC 9457 problem. */
	rejectNext: (problem: Record<string, unknown>) => void;
	/** Never answer the next request to `path`; call `onReceived` when it arrives. */
	holdNext: (path: string, onReceived: () => void) => void;
	close: () => void;
}

async function startFakeCluster(): Promise<FakeCluster> {
	const requests: FakeCluster["requests"] = [];
	let nextProblem: Record<string, unknown> | undefined;
	let held: { path: string; onReceived: () => void } | undefined;
	const server = createServer((req, res) => {
		const request = {
			method: req.method ?? "",
			url: req.url ?? "",
			headers: req.headers,
			body: "",
		};
		requests.push(request);
		req.setEncoding("utf8");
		req.on("data", (chunk: string) => {
			request.body += chunk;
		});
		req.on("end", () => {
			const send = (status: number, body: unknown) => {
				res.writeHead(status, {
					"Content-Type":
						status >= 400 ? "application/problem+json" : "application/json",
					Connection: "close",
				});
				res.end(JSON.stringify(body));
			};
			const url = req.url ?? "";
			if (held && url.endsWith(held.path)) {
				const { onReceived } = held;
				held = undefined;
				onReceived();
				return;
			}
			if (req.method === "GET" && url.endsWith("/topology")) {
				send(200, {
					brokers: [],
					clusterSize: 1,
					partitionsCount: 1,
					replicationFactor: 1,
					gatewayVersion: "8.10.0",
					lastCompletedChangeId: "-1",
				});
				return;
			}
			if (req.method === "POST" && url.endsWith("/process-instances")) {
				send(200, {
					processDefinitionId: PROCESS_ID,
					processDefinitionVersion: 3,
					processDefinitionKey: "2251799813685250",
					processInstanceKey: "2251799813690100",
					tenantId: "<default>",
				});
				return;
			}
			if (req.method === "POST" && url.endsWith("/expression/evaluation")) {
				if (request.body.includes("broken")) {
					send(400, {
						type: "about:blank",
						title: "INVALID_ARGUMENT",
						status: 400,
						detail: "Failed to parse expression 'broken('",
						instance: "/v2/expression/evaluation",
					});
					return;
				}
				send(200, { result: 42, warnings: [] });
				return;
			}
			if (req.method === "POST" && url.endsWith("/incidents/search")) {
				send(200, {
					items: [
						{
							incidentKey: "2251799813690001",
							errorType: "JOB_NO_RETRIES",
							state: "ACTIVE",
							processInstanceKey: "2251799813690000",
							tenantId: "<default>",
						},
					],
					page: { totalItems: 1 },
				});
				return;
			}
			if (
				req.method === "POST" &&
				(url.endsWith("/element-instances/search") ||
					url.endsWith("/message-subscriptions/search"))
			) {
				send(200, {
					items: [{ processInstanceKey: "2251799813690000" }],
					page: { totalItems: 1 },
				});
				return;
			}
			if (
				req.method === "POST" &&
				url.split("?")[0].endsWith("/cluster-variables/search")
			) {
				send(200, {
					items: [
						{
							name: "API_KEY",
							scope: "GLOBAL",
							tenantId: null,
							kind: "SECRET_REFERENCE",
							value: '{"key":"{{secrets.API_KEY}}"}',
							metadata: { kind: "CREDENTIAL" },
							isTruncated: false,
						},
					],
					page: { totalItems: 1 },
				});
				return;
			}
			if (req.method === "PUT" && url.includes("/cluster-variables/")) {
				send(200, {});
				return;
			}
			if (
				req.method === "POST" &&
				url.endsWith("/authentication/me/authorizations/search")
			) {
				send(200, {
					items: [
						{
							authorizationKey: "2251799813690200",
							ownerId: "demo",
							ownerType: "USER",
							resourceType: "CLUSTER_VARIABLE",
							resourceId: "*",
							resourcePropertyName: null,
							permissionTypes: ["READ", "UPDATE"],
						},
					],
					authorizationsEnabled: true,
					page: { totalItems: 1 },
				});
				return;
			}
			if (req.method === "POST" && url.endsWith("/deployments")) {
				if (nextProblem) {
					const problem = nextProblem;
					nextProblem = undefined;
					send(400, problem);
					return;
				}
				send(200, {
					deploymentKey: "2251799813685249",
					tenantId: "<default>",
					deployments: [
						{
							processDefinition: {
								processDefinitionId: PROCESS_ID,
								processDefinitionVersion: 3,
								resourceName: "process.bpmn",
								tenantId: "<default>",
								processDefinitionKey: "2251799813685250",
							},
							decisionDefinition: null,
							decisionRequirements: null,
							form: null,
							resource: null,
						},
					],
				});
				return;
			}
			send(404, { title: "NOT_FOUND", status: 404 });
		});
	});
	const port = await listenOnLoopback(server);
	return {
		baseUrl: `http://127.0.0.1:${port}/v2`,
		requests,
		rejectNext: (problem) => {
			nextProblem = problem;
		},
		holdNext: (path, onReceived) => {
			held = { path, onReceived };
		},
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	};
}

/** A Camunda project: camunda.json, one BPMN file and a README. */
function createProject(descriptor = "{}"): string {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-internal-project-"));
	writeFileSync(join(dir, "camunda.json"), descriptor);
	writeFileSync(join(dir, "process.bpmn"), BPMN);
	writeFileSync(join(dir, "README.md"), "# Not a resource\n");
	return dir;
}

/** A c8ctl data dir with one profile, separate from the isolated default. */
function createDataDir(baseUrl: string): string {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-internal-data-"));
	writeFileSync(
		join(dir, "profiles.json"),
		JSON.stringify({ profiles: [{ name: "embedded", baseUrl }] }),
	);
	return dir;
}

/** A Modeler user-data dir with one connection, as Modeler stores it. */
function createModelerDir(baseUrl: string): string {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-internal-modeler-"));
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			"connectionManagerPlugin.c8connections": [
				{
					id: "connection-1",
					name: "Local",
					targetType: "selfHosted",
					contactPoint: baseUrl,
					authType: "none",
				},
			],
		}),
	);
	return dir;
}

const SECRETS = [
	"secret-client-secret",
	"secret-password",
	"secret-header-value",
	"secret-modeler-password",
	"secret-cloud-secret",
];

/** Profiles and Modeler connections with every kind of secret. */
function createProfileDirs(baseUrl: string): {
	dataDir: string;
	modelerDir: string;
} {
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-internal-data-"));
	writeFileSync(
		join(dataDir, "profiles.json"),
		JSON.stringify({
			profiles: [
				{
					name: "basic",
					baseUrl,
					username: "demo",
					password: "secret-password",
					defaultTenantId: "tenant-a",
					headers: { "X-Api-Key": "secret-header-value" },
				},
				{
					name: "oauth",
					baseUrl: "https://cluster.example/v2",
					clientId: "client",
					clientSecret: "secret-client-secret",
					oAuthUrl: "https://login.example/oauth/token",
					audience: "zeebe",
				},
			],
		}),
	);
	const modelerDir = mkdtempSync(join(tmpdir(), "c8ctl-internal-modeler-"));
	writeFileSync(
		join(modelerDir, "settings.json"),
		JSON.stringify({
			"connectionManagerPlugin.c8connections": [
				{
					id: "connection-basic",
					name: "Local",
					targetType: "selfHosted",
					contactPoint: baseUrl,
					authType: "basic",
					basicAuthUsername: "modeler-user",
					basicAuthPassword: "secret-modeler-password",
				},
				{
					id: "connection-cloud",
					name: "SaaS",
					targetType: "camundaCloud",
					camundaCloudClusterUrl: "https://bru-2.zeebe.example/abc",
					camundaCloudClientId: "cloud-client",
					camundaCloudClientSecret: "secret-cloud-secret",
				},
			],
		}),
	);
	return { dataDir, modelerDir };
}

/**
 * Make every read of the CLI runtime throw. The runtime module is shared
 * with the internal entry point, so a service that reads session or
 * per-invocation state fails the test.
 */
function poisonCliRuntime(): void {
	const { c8ctl } = require("@camunda8/cli/runtime");
	const keys = new Set([
		...Object.getOwnPropertyNames(c8ctl),
		...Object.getOwnPropertyNames(Object.getPrototypeOf(c8ctl)),
	]);
	keys.delete("constructor");
	for (const key of keys) {
		Object.defineProperty(c8ctl, key, {
			get() {
				throw new Error(`service read the CLI runtime: c8ctl.${key}`);
			},
			set() {
				throw new Error(`service wrote the CLI runtime: c8ctl.${key}`);
			},
		});
	}
}

describe("@camunda8/cli/internal", () => {
	const api: typeof InternalApi = require("@camunda8/cli/internal");
	let cluster: FakeCluster;

	before(async () => {
		cluster = await startFakeCluster();
		// A host's environment must not reach the cluster client.
		process.env.CAMUNDA_AUTH_STRATEGY = "BASIC";
		process.env.CAMUNDA_BASIC_AUTH_USERNAME = "host-user";
		process.env.CAMUNDA_BASIC_AUTH_PASSWORD = "host-password";
		poisonCliRuntime();
	});

	after(() => {
		cluster.close();
	});

	test("exports the services and the contract types' runtime values", () => {
		assert.deepStrictEqual(Object.keys(api).sort(), [
			"C8CTL_ERROR_CODES",
			"C8ctlError",
			"activateJobs",
			"addExtension",
			"addProfile",
			"assignGroup",
			"assignMappingRule",
			"assignRole",
			"assignUser",
			"authLogin",
			"authLogout",
			"authLogoutAll",
			"awaitProcessInstance",
			"callConsoleOperation",
			"callConsoleOperationByName",
			"callConsoleOperationRequest",
			"callExtensionOperation",
			"callExtensionOperationRequest",
			"callHubOperation",
			"callHubOperationByName",
			"callHubOperationRequest",
			"callOperation",
			"callOperationByName",
			"callOperationRequest",
			"callPagedOperation",
			"cancelProcessInstance",
			"completeJob",
			"completeUserTask",
			"correlateMessage",
			"createAuthorization",
			"createClusterClient",
			"createClusterVariable",
			"createConsoleServiceClient",
			"createGroup",
			"createHubServiceClient",
			"createMappingRule",
			"createProcessInstance",
			"createRole",
			"createTenant",
			"createUser",
			"deleteAuthorization",
			"deleteClusterVariable",
			"deleteGroup",
			"deleteMappingRule",
			"deleteRole",
			"deleteTenant",
			"deleteUser",
			"deploy",
			"evaluateExpression",
			"failJob",
			"getApiCatalogStatus",
			"getAuthAccessToken",
			"getAuthorization",
			"getClusterVariable",
			"getExtension",
			"getGroup",
			"getIncident",
			"getMappingRule",
			"getProcessDefinition",
			"getProcessDefinitionForm",
			"getProcessDefinitionXml",
			"getProcessInstance",
			"getProfile",
			"getRole",
			"getTenant",
			"getTopology",
			"getUser",
			"getUserTaskForm",
			"isC8ctlError",
			"isClusterOperation",
			"isConsoleOperation",
			"isHubOperation",
			"listAuthLogins",
			"listAuthorizations",
			"listClusterVariables",
			"listExtensions",
			"listGroups",
			"listIncidents",
			"listJobs",
			"listMappingRules",
			"listProcessDefinitions",
			"listProcessInstances",
			"listProfiles",
			"listRoles",
			"listSecrets",
			"listTenants",
			"listUserTasks",
			"listUsers",
			"loadExtensions",
			"migrateProcessInstance",
			"migrateProcessInstances",
			"modifyProcessInstance",
			"modifyProcessInstances",
			"profileExtensionEndpoint",
			"publishMessage",
			"rawRequest",
			"rawRequestPreview",
			"rawResponse",
			"refreshApiCatalog",
			"removeExtension",
			"removeProfile",
			"resetApiCatalog",
			"resolveAuthTarget",
			"resolveDeployment",
			"resolveExtensionCall",
			"resolveExtensionProfile",
			"resolveIncident",
			"resumeProcessInstance",
			"searchAuthorizations",
			"searchClusterVariables",
			"searchElementInstances",
			"searchGroups",
			"searchIncidents",
			"searchJobs",
			"searchMappingRules",
			"searchMessageSubscriptions",
			"searchProcessDefinitions",
			"searchProcessInstances",
			"searchRoles",
			"searchTenants",
			"searchText",
			"searchUserTasks",
			"searchUsers",
			"searchVariables",
			"searchWaitStates",
			"setExtensionEndpoint",
			"setVariable",
			"suspendProcessInstance",
			"trustAuthHost",
			"unassignGroup",
			"unassignMappingRule",
			"unassignRole",
			"unassignUser",
			"unsetExtensionEndpoint",
			"updateClusterVariable",
			"updateExtension",
			"updateJob",
			"updateProfile",
		]);
	});

	test("cluster services return the API objects and classify failures", async () => {
		const dataDir = createDataDir(cluster.baseUrl);

		const { items } = await api.listIncidents(
			{ target: { profile: "embedded" }, state: "ACTIVE" },
			{ dataDir },
		);
		assert.deepStrictEqual(
			items.map((incident) => incident.incidentKey),
			["2251799813690001"],
		);

		await assert.rejects(
			api.getIncident(
				{ target: { profile: "embedded" }, incidentKey: "404" },
				{ dataDir },
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "not-found");
				assert.strictEqual(error.problem?.status, 404);
				return true;
			},
		);
	});

	test("callOperation calls any SDK operation and classifies failures", async () => {
		const dataDir = createDataDir(cluster.baseUrl);

		const page = await api.callOperation(
			{
				target: { profile: "embedded" },
				operation: "searchIncidents",
				input: { filter: { state: "ACTIVE" } },
			},
			{ dataDir },
		);
		assert.deepStrictEqual(
			page.items.map((incident) => incident.incidentKey),
			["2251799813690001"],
		);

		await assert.rejects(
			api.callOperation(
				{
					target: { profile: "embedded" },
					operation: "getIncident",
					input: { incidentKey: "404" },
				},
				{ dataDir },
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "not-found");
				assert.strictEqual(error.problem?.status, 404);
				return true;
			},
		);

		await assert.rejects(
			api.callOperationByName(
				{
					target: { profile: "embedded" },
					operation: "noSuchOperation",
					input: {},
				},
				{ dataDir },
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "invalid-input");
				assert.strictEqual(error.field, "operation");
				return true;
			},
		);
	});

	test("callOperation fills the default tenant and previews the same request", async () => {
		const requestsBefore = cluster.requests.length;
		const input = {
			operation: "createProcessInstance",
			input: { processDefinitionId: PROCESS_ID },
		};

		await api.callOperationByName(
			{ ...input, target: { profile: "embedded" }, tenantId: "tenant-a" },
			{ dataDir: createDataDir(cluster.baseUrl) },
		);
		const sent = cluster.requests.slice(requestsBefore);
		assert.strictEqual(sent.length, 1);
		assert.strictEqual(JSON.parse(sent[0].body).tenantId, "tenant-a");

		const preview = api.callOperationRequest(input, "tenant-a", {
			restAddress: cluster.baseUrl,
		});
		assert.strictEqual(preview.method, "POST");
		assert.strictEqual(preview.url, `${cluster.baseUrl}/process-instances`);
		assert.deepStrictEqual(preview.body, {
			processDefinitionId: PROCESS_ID,
			tenantId: "tenant-a",
		});
	});

	test("request previews keep an omitted body omitted", () => {
		const cluster = api.callOperationRequest(
			{ operation: "searchIncidents", input: undefined },
			undefined,
			{ restAddress: "http://cluster.example/v2" },
		);
		assert.strictEqual(cluster.body, undefined);
		const hub = api.callHubOperationRequest(
			{ operation: "searchCatalogAssets", input: undefined },
			"https://hub.example/api",
		);
		assert.strictEqual(hub.body, undefined);
	});

	test("request previews turn a missing path parameter into invalid-input", () => {
		const isInvalidInput = (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "invalid-input");
			assert.match(error.message, /Missing path parameter/);
			return true;
		};
		assert.throws(
			() =>
				api.callOperationRequest(
					{ operation: "getProcessInstance", input: {} },
					undefined,
					{ restAddress: "http://cluster.example/v2" },
				),
			isInvalidInput,
		);
		assert.throws(
			() =>
				api.callHubOperationRequest(
					{ operation: "getFolder", input: {} },
					"https://hub.example/api",
				),
			isInvalidInput,
		);
	});

	test("callOperationRequest fills the tenant of by-ID union variants only", () => {
		const options = { restAddress: cluster.baseUrl };
		const byId = api.callOperationRequest(
			{
				operation: "suspendProcessDefinitions",
				input: { processDefinitionId: PROCESS_ID },
			},
			"tenant-a",
			options,
		);
		assert.deepStrictEqual(byId.body, {
			processDefinitionId: PROCESS_ID,
			tenantId: "tenant-a",
		});
		const explicit = api.callOperationRequest(
			{
				operation: "resumeProcessDefinitions",
				input: { processDefinitionId: PROCESS_ID, tenantId: "tenant-b" },
			},
			"tenant-a",
			options,
		);
		assert.deepStrictEqual(explicit.body, {
			processDefinitionId: PROCESS_ID,
			tenantId: "tenant-b",
		});
		const byKey = api.callOperationRequest(
			{
				operation: "suspendProcessDefinitions",
				input: { processDefinitionKey: "2251799813685249" },
			},
			"tenant-a",
			options,
		);
		assert.deepStrictEqual(byKey.body, {
			processDefinitionKey: "2251799813685249",
		});
	});

	test("every SDK operation is a cluster operation with a request preview", async () => {
		const { operations } = await import(
			"@camunda8/orchestration-cluster-api/operations"
		);
		const { CamundaClient } = await import(
			"@camunda8/orchestration-cluster-api"
		);
		const methods = Object.keys(operations).filter(
			(name) =>
				typeof Reflect.get(CamundaClient.prototype, name) === "function",
		);
		assert.ok(methods.length > 100);
		for (const operation of methods) {
			assert.ok(api.isClusterOperation(operation), operation);
			const meta: unknown = Reflect.get(operations, operation);
			const pathParams =
				typeof meta === "object" && meta !== null
					? Reflect.get(meta, "pathParams")
					: [];
			const input = Object.fromEntries(
				(Array.isArray(pathParams) ? pathParams : []).map((p) => [p, "1"]),
			);
			const preview = api.callOperationRequest(
				{ operation, input },
				undefined,
				{
					restAddress: cluster.baseUrl,
				},
			);
			assert.strictEqual(
				new URL(preview.url).origin,
				new URL(cluster.baseUrl).origin,
				operation,
			);
		}
	});

	test("callPagedOperation collects pages up to the limit", async () => {
		let pages = 0;
		const client = {
			searchProcessDefinitions: async () => {
				pages++;
				return {
					items: [{ processDefinitionId: PROCESS_ID, version: pages }],
					page: { endCursor: `cursor-${pages}`, totalItems: 100 },
				};
			},
		};
		// biome-ignore lint/plugin: test stub for CamundaClient with only the searched method
		const target = { client } as unknown as InternalApi.Target;

		const { items } = await api.callPagedOperation(
			{ target, operation: "searchProcessDefinitions", input: {}, limit: 3 },
			{},
		);

		assert.deepStrictEqual(
			items.map((d) => d.version),
			[1, 2, 3],
		);
	});

	test("callPagedOperation pages offset-only searches by `from`", async () => {
		const requested: unknown[] = [];
		const client = {
			getProcessDefinitionInstanceStatistics: async (input: {
				page?: { from?: number; limit?: number };
			}) => {
				requested.push(input.page);
				const from = input.page?.from ?? 0;
				const size = Math.min(input.page?.limit ?? 100, 250 - from);
				return {
					items: Array.from({ length: size }, (_, i) => ({
						processDefinitionId: `p-${from + i}`,
					})),
					page: { totalItems: 250, endCursor: null, startCursor: null },
				};
			},
		};
		// biome-ignore lint/plugin: test stub for CamundaClient with only the searched method
		const target = { client } as unknown as InternalApi.Target;

		const { items } = await api.callPagedOperation(
			{
				target,
				operation: "getProcessDefinitionInstanceStatistics",
				input: {},
			},
			{},
		);

		assert.strictEqual(items.length, 250);
		assert.deepStrictEqual(requested, [
			{ limit: 100 },
			{ limit: 100, from: 100 },
			{ limit: 100, from: 200 },
		]);
	});

	test("callPagedOperation rejects a backward page.before cursor", async () => {
		let called = false;
		const client = {
			searchProcessDefinitions: async () => {
				called = true;
				return { items: [], page: { totalItems: 0 } };
			},
		};
		// biome-ignore lint/plugin: test stub for CamundaClient with only the searched method
		const target = { client } as unknown as InternalApi.Target;
		await assert.rejects(
			api.callPagedOperation(
				{
					target,
					operation: "searchProcessDefinitions",
					// biome-ignore lint/plugin: a plain string stands in for the branded cursor
					input: { page: { before: "cursor-1" as unknown as never } },
				},
				{},
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "invalid-input");
				assert.strictEqual(error.field, "page.before");
				return true;
			},
		);
		assert.strictEqual(called, false);
	});

	test("callPagedOperation refuses a non-search operation before sending it", async () => {
		let called = false;
		const client = {
			deleteGroup: async () => {
				called = true;
				return undefined;
			},
		};
		// biome-ignore lint/plugin: test stub for CamundaClient with only the called method
		const target = { client } as unknown as InternalApi.Target;
		await assert.rejects(
			api.callPagedOperation(
				// biome-ignore lint/plugin: a JavaScript host can pass any operation name
				{ target, operation: "deleteGroup", input: { groupId: "g" } } as never,
				{},
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "invalid-input");
				assert.strictEqual(error.field, "operation");
				return true;
			},
		);
		assert.strictEqual(called, false);
	});

	test("callPagedOperation refuses a query whose result is not paged before sending it", async () => {
		let called = false;
		const client = {
			getProcessDefinitionStatistics: async () => {
				called = true;
				return { items: [] };
			},
		};
		// biome-ignore lint/plugin: test stub for CamundaClient with only the called method
		const target = { client } as unknown as InternalApi.Target;
		await assert.rejects(
			api.callPagedOperation(
				{
					target,
					// biome-ignore lint/plugin: a JavaScript host can pass any operation name
					operation: "getProcessDefinitionStatistics" as never,
					// biome-ignore lint/plugin: a JavaScript host can pass any input
					input: { processDefinitionKey: "1" } as never,
				},
				{},
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "invalid-input");
				assert.strictEqual(error.field, "operation");
				return true;
			},
		);
		assert.strictEqual(called, false);
	});

	test("callPagedOperation accepts an undefined page.before", async () => {
		const client = {
			searchProcessDefinitions: async () => ({
				items: [{ id: 1 }],
				page: { totalItems: 1 },
			}),
		};
		// biome-ignore lint/plugin: test stub for CamundaClient with only the searched method
		const target = { client } as unknown as InternalApi.Target;
		const result = await api.callPagedOperation(
			{
				target,
				operation: "searchProcessDefinitions",
				input: { page: { before: undefined } },
			},
			{},
		);
		assert.strictEqual(result.items.length, 1);
	});

	test("callPagedOperation honours waitUpToMs on the first page only", async () => {
		const waits: unknown[] = [];
		let pages = 0;
		const client = {
			searchProcessDefinitions: async (_page: unknown, options: unknown) => {
				pages++;
				waits.push(options);
				return {
					items: [{ processDefinitionId: PROCESS_ID, version: pages }],
					page: { endCursor: `cursor-${pages}`, totalItems: 2 },
				};
			},
		};
		// biome-ignore lint/plugin: test stub for CamundaClient with only the searched method
		const target = { client } as unknown as InternalApi.Target;

		await api.callPagedOperation(
			{
				target,
				operation: "searchProcessDefinitions",
				input: {},
				waitUpToMs: 5000,
			},
			{},
		);

		assert.deepStrictEqual(waits, [
			{ consistency: { waitUpToMs: 5000 } },
			{ consistency: { waitUpToMs: 0 } },
		]);
	});

	test("callPagedOperation cancels the in-flight SDK page request on abort", async () => {
		const controller = new AbortController();
		let cancelled = false;
		const client = {
			searchProcessDefinitions: () => {
				const pending = new Promise(() => {});
				setImmediate(() => controller.abort());
				return Object.assign(pending, {
					cancel: () => {
						cancelled = true;
					},
				});
			},
		};
		// biome-ignore lint/plugin: test stub for CamundaClient with only the searched method
		const target = { client } as unknown as InternalApi.Target;

		await assert.rejects(
			api.callPagedOperation(
				{ target, operation: "searchProcessDefinitions", input: {} },
				{ signal: controller.signal },
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "cancelled");
				return true;
			},
		);
		assert.ok(cancelled, "the SDK request's cancel() was called");
	});

	test("callOperation sends nothing after the host aborted", async () => {
		const requestsBefore = cluster.requests.length;

		await assert.rejects(
			api.callOperation(
				{
					target: { profile: "embedded" },
					operation: "getTopology",
					input: undefined,
				},
				{
					dataDir: createDataDir(cluster.baseUrl),
					signal: AbortSignal.abort(),
				},
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "cancelled");
				return true;
			},
		);
		assert.strictEqual(cluster.requests.length, requestsBefore);
	});

	test("callOperation rejects with `cancelled` when the host aborts the request in flight", async () => {
		const controller = new AbortController();
		cluster.holdNext("/incidents/search", () => controller.abort());

		const search = api.callOperation(
			{
				target: { profile: "embedded" },
				operation: "searchIncidents",
				input: {},
			},
			{ dataDir: createDataDir(cluster.baseUrl), signal: controller.signal },
		);

		await assert.rejects(search, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "cancelled");
			return true;
		});
	});

	test("callHubOperation sends a valid call to ctx.env's address through ctx.fetch", async () => {
		const poisoned = "http://process-env.invalid";
		const saved = process.env.CAMUNDA_HUB_ADDRESS;
		process.env.CAMUNDA_HUB_ADDRESS = poisoned;
		const urls: string[] = [];
		try {
			const result = await api.callHubOperationByName(
				{ operation: "searchCatalogAssets", input: {} },
				{
					env: {
						CAMUNDA_HUB_ADDRESS: "https://ctx-env.hub.example",
						CAMUNDA_AUTH_STRATEGY: "NONE",
						CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: "1",
						CAMUNDA_SDK_VALIDATION: "none",
					},
					fetch: async (input) => {
						urls.push(input instanceof Request ? input.url : String(input));
						return new Response(JSON.stringify({ items: [] }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				},
			);
			assert.deepStrictEqual(result, { items: [] });
		} finally {
			if (saved === undefined) delete process.env.CAMUNDA_HUB_ADDRESS;
			else process.env.CAMUNDA_HUB_ADDRESS = saved;
		}
		assert.strictEqual(urls.length, 1);
		assert.strictEqual(new URL(urls[0]).origin, "https://ctx-env.hub.example");
	});

	test("callHubOperation reads its configuration from ctx.env only", async () => {
		await assert.rejects(
			api.callHubOperationByName(
				{ operation: "noSuchOperation", input: {} },
				{},
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "invalid-input");
				return true;
			},
		);
		const preview = api.callHubOperationRequest(
			{ operation: "searchCatalogAssets", input: {} },
			"https://hub.example/api",
		);
		const hubUrl = new URL(preview.url);
		assert.strictEqual(hubUrl.origin, "https://hub.example");
		assert.ok(hubUrl.pathname.startsWith("/api/"), hubUrl.pathname);
	});

	test("deploy sends a project to a profile from an explicit data dir and reports progress", async () => {
		const project = createProject();
		const events: InternalApi.C8ctlEvent[] = [];
		const requestsBefore = cluster.requests.length;

		const result = await api.deploy(
			{ target: { profile: "embedded" }, paths: [project] },
			{
				dataDir: createDataDir(cluster.baseUrl),
				onProgress: (event) => events.push(event),
			},
		);

		assert.strictEqual(result.deployment.deploymentKey, "2251799813685249");
		assert.strictEqual(result.deployment.tenantId, "<default>");
		assert.deepStrictEqual(
			result.deployment.processes.map((p) => p.processDefinitionId),
			[PROCESS_ID],
		);
		assert.deepStrictEqual(result.files, {
			"2251799813685250": {
				path: join(project, "process.bpmn"),
				name: "process.bpmn",
				group: { kind: "project", root: project },
			},
		});
		assert.deepStrictEqual(result.unmatchedFiles, []);
		assert.deepStrictEqual(
			events.flatMap((event) =>
				event.type === "progress" ? [event.phase] : [],
			),
			["check-server", "resolve", "resolved", "deploy"],
		);
		assert.ok(
			cluster.requests
				.slice(requestsBefore)
				.every((request) => request.headers.authorization === undefined),
			"the host's CAMUNDA_* credentials leaked into the request",
		);
	});

	test("deploy resolves a Desktop Modeler connection from the Modeler dir", async () => {
		const result = await api.deploy(
			{ target: { profile: "modeler:connection-1" }, paths: [createProject()] },
			{ modelerDir: createModelerDir(cluster.baseUrl) },
		);

		assert.deepStrictEqual(
			result.deployment.processes.map((p) => p.processDefinitionId),
			[PROCESS_ID],
		);
	});

	test("resolveDeployment lists the files without contacting a cluster", async () => {
		const project = createProject(
			JSON.stringify({ deployResources: ["*.bpmn", "*.md"] }),
		);
		const requestsBefore = cluster.requests.length;

		const result = await api.resolveDeployment({ paths: [project] });

		assert.deepStrictEqual(result.files.map((file) => file.name).sort(), [
			"README.md",
			"process.bpmn",
		]);
		assert.deepStrictEqual(result.descriptorRoots, [project]);
		assert.strictEqual(cluster.requests.length, requestsBefore);
	});

	test("resolveDeployment does not read the files it lists", async () => {
		const project = createProject();
		chmodSync(join(project, "process.bpmn"), 0o000);

		const result = await api.resolveDeployment({ paths: [project] });

		assert.deepStrictEqual(
			result.files.map((file) => file.name),
			["process.bpmn"],
		);
	});

	test("resolveDeployment rejects with `cancelled` when the host aborts during the walk", async () => {
		const project = createProject();
		mkdirSync(join(project, "sub"));
		writeFileSync(join(project, "sub", "task.bpmn"), BPMN);
		const controller = new AbortController();

		const resolving = api.resolveDeployment(
			{ paths: [project] },
			{ signal: controller.signal },
		);
		controller.abort();

		await assert.rejects(resolving, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "cancelled");
			return true;
		});
	});

	test("an unreadable file or folder outside `deployResources` is a `read-error`", {
		skip:
			(process.platform === "win32" && "POSIX permissions only") ||
			(process.getuid?.() === 0 && "root can read any file"),
	}, async () => {
		const dataDir = createDataDir(cluster.baseUrl);
		const readErrorOf = (promise: Promise<unknown>) =>
			assert.rejects(promise, (error: unknown) => {
				assert.ok(api.isC8ctlError(error), String(error));
				assert.strictEqual(error.code, "read-error");
				return true;
			});

		const lockedFile = createProject();
		chmodSync(join(lockedFile, "process.bpmn"), 0o000);
		const lockedFolder = createProject();
		mkdirSync(join(lockedFolder, "sub"));
		chmodSync(join(lockedFolder, "sub"), 0o000);
		try {
			await readErrorOf(
				api.deploy(
					{ target: { profile: "embedded" }, paths: [lockedFile] },
					{ dataDir },
				),
			);
			await readErrorOf(
				api.deploy(
					{
						target: { profile: "embedded" },
						paths: [join(lockedFile, "process.bpmn")],
					},
					{ dataDir },
				),
			);
			await readErrorOf(api.resolveDeployment({ paths: [lockedFolder] }));
		} finally {
			chmodSync(join(lockedFile, "process.bpmn"), 0o644);
			chmodSync(join(lockedFolder, "sub"), 0o755);
		}
	});

	test("failures carry stable codes", async () => {
		const dataDir = createDataDir(cluster.baseUrl);
		const codeOf = (promise: Promise<unknown>) =>
			promise.then(
				() => assert.fail("expected the service to fail"),
				(error: unknown) => {
					assert.ok(api.isC8ctlError(error), String(error));
					return error;
				},
			);

		const unknownProfile = await codeOf(
			api.deploy(
				{ target: { profile: "missing" }, paths: [createProject()] },
				{ dataDir },
			),
		);
		assert.strictEqual(unknownProfile.code, "profile-not-found");
		assert.strictEqual(unknownProfile.field, "target.profile");

		const invalidConfig = await codeOf(
			api.resolveDeployment({
				paths: [createProject('{ "deployResources": "x" }')],
			}),
		);
		assert.strictEqual(invalidConfig.code, "invalid-config");

		cluster.rejectNext({
			type: "about:blank",
			title: "INVALID_ARGUMENT",
			status: 400,
			detail: "Command 'CREATE' rejected",
			instance: "/v2/deployments",
		});
		const rejected = await codeOf(
			api.deploy(
				{ target: { profile: "embedded" }, paths: [createProject()] },
				{ dataDir },
			),
		);
		assert.strictEqual(rejected.code, "deployment-rejected");
		assert.strictEqual(rejected.problem?.title, "INVALID_ARGUMENT");
		assert.strictEqual(rejected.problem?.status, 400);
		assert.deepStrictEqual(rejected.toJSON().code, "deployment-rejected");

		const closed = createServer();
		const closedPort = await listenOnLoopback(closed);
		closed.close();
		const unreachable = await codeOf(
			api.deploy(
				{
					target: {
						cluster: {
							baseUrl: `http://127.0.0.1:${closedPort}/v2`,
							authStrategy: "NONE",
						},
					},
					paths: [createProject()],
				},
				{},
			),
		);
		assert.strictEqual(unreachable.code, "connection-failed");

		const incomplete = await codeOf(
			api.getTopology(
				{
					target: {
						cluster: {
							baseUrl: cluster.baseUrl,
							authStrategy: "BASIC",
							username: "demo",
						},
					},
				},
				{},
			),
		);
		assert.strictEqual(incomplete.code, "invalid-connection");
		assert.match(
			JSON.stringify(incomplete.details?.issues),
			/CAMUNDA_BASIC_AUTH_PASSWORD/,
		);
	});

	test("listProfiles returns profiles and Modeler connections without secrets", async () => {
		const dirs = createProfileDirs(cluster.baseUrl);

		const result = await api.listProfiles({}, dirs);

		assert.deepStrictEqual(result.items, [
			{
				name: "basic",
				ref: "basic",
				source: "c8ctl",
				baseUrl: cluster.baseUrl,
				authStrategy: "BASIC",
				tenantId: "tenant-a",
				username: "demo",
				hasPassword: true,
			},
			{
				name: "oauth",
				ref: "oauth",
				source: "c8ctl",
				baseUrl: "https://cluster.example/v2",
				authStrategy: "OAUTH",
				clientId: "client",
				oAuthUrl: "https://login.example/oauth/token",
				audience: "zeebe",
				hasClientSecret: true,
			},
			{
				name: "modeler:Local",
				ref: "modeler:connection-basic",
				source: "modeler",
				baseUrl: cluster.baseUrl,
				authStrategy: "BASIC",
				username: "modeler-user",
				hasPassword: true,
			},
			{
				name: "modeler:SaaS",
				ref: "modeler:connection-cloud",
				source: "modeler",
				baseUrl: "https://bru-2.zeebe.example/abc",
				authStrategy: "OAUTH",
				clientId: "cloud-client",
				oAuthUrl: "https://login.cloud.camunda.io/oauth/token",
				hasClientSecret: true,
			},
		]);
		const serialized = JSON.stringify(result);
		for (const secret of SECRETS) {
			assert.ok(!serialized.includes(secret), `leaked ${secret}`);
		}
	});

	test("a client from createClusterClient shares one OAuth token across calls", async () => {
		let tokenRequests = 0;
		const tokenServer = createServer((_req, res) => {
			tokenRequests++;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					access_token: "token",
					token_type: "Bearer",
					expires_in: 3600,
				}),
			);
		});
		const tokenPort = await listenOnLoopback(tokenServer);
		const target = {
			cluster: {
				baseUrl: cluster.baseUrl,
				authStrategy: "OAUTH" as const,
				oAuthUrl: `http://127.0.0.1:${tokenPort}/token`,
				clientId: "client",
				clientSecret: "secret",
				audience: "zeebe",
			},
		};
		try {
			const { client } = await api.createClusterClient({ target });
			for (let poll = 0; poll < 2; poll++) {
				await Promise.all([
					api.getTopology({ target: { client } }),
					api.getTopology({ target: { client } }),
				]);
			}
			assert.strictEqual(tokenRequests, 1);
		} finally {
			tokenServer.close();
		}
	});

	test("listProfiles refs are targets for cluster services", async () => {
		const dirs = createProfileDirs(cluster.baseUrl);
		const { items } = await api.listProfiles({}, dirs);
		const local = items.filter((item) => item.baseUrl === cluster.baseUrl);

		for (const { ref } of local) {
			const topology = await api.getTopology(
				{ target: { profile: ref } },
				dirs,
			);
			assert.strictEqual(topology.gatewayVersion, "8.10.0");
		}
		const deployed = await api.deploy(
			{
				target: { profile: "modeler:connection-basic" },
				paths: [createProject()],
			},
			dirs,
		);

		assert.deepStrictEqual(
			local.map((item) => item.ref),
			["basic", "modeler:connection-basic"],
		);
		assert.strictEqual(deployed.deployment.deploymentKey, "2251799813685249");
	});

	test("getProfile resolves a profile or reports `profile-not-found`", async () => {
		const dirs = createProfileDirs(cluster.baseUrl);
		const missingDir = join(dirs.dataDir, "missing");

		const byRef = await api.getProfile(
			{ name: "modeler:connection-cloud" },
			dirs,
		);
		const missing = api.getProfile({ name: "nope" }, { dataDir: missingDir });

		assert.strictEqual(byRef.name, "modeler:SaaS");
		await assert.rejects(missing, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "profile-not-found");
			assert.strictEqual(error.field, "name");
			return true;
		});
		assert.ok(!existsSync(missingDir), "a read created the data dir");
	});

	test("addProfile saves a profile with a new id and replaces one only when asked, keeping its id", async () => {
		const dataDir = join(
			mkdtempSync(join(tmpdir(), "c8ctl-internal-data-")),
			"new",
		);
		const profile = {
			name: "added",
			baseUrl: cluster.baseUrl,
			username: "demo",
			password: "secret-password",
		};

		const added = await api.addProfile({ profile }, { dataDir });
		const [{ id }] = JSON.parse(
			readFileSync(join(dataDir, "profiles.json"), "utf-8"),
		).profiles;
		const exists = api.addProfile({ profile }, { dataDir });
		await assert.rejects(exists, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "profile-exists");
			assert.strictEqual(error.field, "profile.name");
			return true;
		});
		await api.addProfile(
			{
				profile: { name: "added", baseUrl: "http://other/v2", tenantId: "t" },
				replace: true,
			},
			{ dataDir },
		);

		assert.deepStrictEqual(added, { name: "added" });
		assert.match(id, /^[0-9a-f-]{36}$/);
		assert.deepStrictEqual(
			JSON.parse(readFileSync(join(dataDir, "profiles.json"), "utf-8")),
			{
				profiles: [
					{
						name: "added",
						baseUrl: "http://other/v2",
						defaultTenantId: "t",
						id,
					},
				],
			},
		);
	});

	test("addProfile rejects reserved names and malformed fields", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-internal-data-"));
		const codeAndField = (promise: Promise<unknown>) =>
			promise.then(
				() => assert.fail("expected the service to fail"),
				(error: unknown) => {
					assert.ok(api.isC8ctlError(error), String(error));
					return [error.code, error.field];
				},
			);

		const reserved = await codeAndField(
			api.addProfile(
				{ profile: { name: "modeler:x", baseUrl: "http://x/v2" } },
				{ dataDir },
			),
		);
		const malformed = await codeAndField(
			api.addProfile(
				{
					profile: {
						name: "x",
						baseUrl: "http://x/v2",
						headers: JSON.parse('{ "X-Count": 1 }'),
					},
				},
				{ dataDir },
			),
		);

		assert.deepStrictEqual(reserved, ["invalid-input", "profile.name"]);
		assert.deepStrictEqual(malformed, ["invalid-input", "profile.headers"]);
		assert.ok(!existsSync(join(dataDir, "profiles.json")));
	});

	test("a host stores its fields with a profile, and replacing keeps the id", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-internal-data-"));
		const fields = {
			id: "8f14e45f-ceea-467a-9575-0d3c6c4a1b2e",
			targetType: "selfHosted" as const,
			operateUrl: "http://localhost:8080/operate",
			tasklistUrl: "http://localhost:8080/tasklist",
		};

		await api.addProfile(
			{ profile: { name: "dev", baseUrl: cluster.baseUrl, ...fields } },
			{ dataDir },
		);
		await api.addProfile(
			{
				profile: { name: "dev", baseUrl: cluster.baseUrl, username: "demo" },
				replace: true,
			},
			{ dataDir },
		);

		assert.deepStrictEqual(await api.getProfile({ name: "dev" }, { dataDir }), {
			name: "dev",
			ref: "dev",
			source: "c8ctl",
			baseUrl: cluster.baseUrl,
			id: fields.id,
			authStrategy: "NONE",
			username: "demo",
		});
	});

	test("updateProfile changes the given fields and keeps the secrets", async () => {
		const dirs = createProfileDirs(cluster.baseUrl);
		const read = () =>
			JSON.parse(readFileSync(join(dirs.dataDir, "profiles.json"), "utf-8"))
				.profiles;
		const [, oauth] = read();

		const updated = await api.updateProfile(
			{
				name: "basic",
				profile: {
					name: "renamed",
					baseUrl: "http://other/v2",
					operateUrl: "http://other/operate",
					tenantId: null,
				},
			},
			dirs,
		);

		assert.deepStrictEqual(updated, { name: "renamed" });
		assert.deepStrictEqual(read(), [
			{
				name: "renamed",
				baseUrl: "http://other/v2",
				username: "demo",
				password: "secret-password",
				headers: { "X-Api-Key": "secret-header-value" },
				operateUrl: "http://other/operate",
			},
			oauth,
		]);
	});

	test("updateProfile rejects what it cannot change", async () => {
		const dirs = createProfileDirs(cluster.baseUrl);
		await api.addProfile(
			{ profile: { name: "taken", baseUrl: "http://x/v2", id: "id-1" } },
			dirs,
		);
		const before = readFileSync(join(dirs.dataDir, "profiles.json"), "utf-8");
		const codeAndField = (promise: Promise<unknown>) =>
			promise.then(
				() => assert.fail("expected the service to fail"),
				(error: unknown) => {
					assert.ok(api.isC8ctlError(error), String(error));
					return [error.code, error.field];
				},
			);
		// JSON.parse: some updates are invalid on purpose, as a JavaScript
		// host could send them.
		const update = (name: string, profile: Record<string, unknown>) =>
			codeAndField(
				api.updateProfile(
					{ name, profile: JSON.parse(JSON.stringify(profile)) },
					dirs,
				),
			);

		const results = [
			await update("nope", { baseUrl: "http://x/v2" }),
			await update("modeler:Local", { baseUrl: "http://x/v2" }),
			await update("basic", { name: "oauth" }),
			await update("taken", { id: "other" }),
			await update("basic", { baseUrl: null }),
			await update("basic", { targetType: "cloud" }),
		];

		assert.deepStrictEqual(results, [
			["profile-not-found", "name"],
			["invalid-input", "name"],
			["profile-exists", "profile.name"],
			["invalid-input", "profile.id"],
			["invalid-input", "profile.baseUrl"],
			["invalid-input", "profile.targetType"],
		]);
		assert.strictEqual(
			readFileSync(join(dirs.dataDir, "profiles.json"), "utf-8"),
			before,
		);
	});

	test("a profile without an id gets one, and then takes over the Modeler connection", async () => {
		const dirs = createProfileDirs(cluster.baseUrl);

		await api.updateProfile(
			{ name: "basic", profile: { id: "connection-basic" } },
			dirs,
		);

		assert.deepStrictEqual(
			(await api.listProfiles({}, dirs)).items.map((item) => item.ref),
			["basic", "oauth", "modeler:connection-cloud"],
		);
	});

	test("a Modeler connection that a profile took over resolves to the profile", async () => {
		const dirs = createProfileDirs(cluster.baseUrl);
		await api.updateProfile(
			{ name: "basic", profile: { id: "connection-basic" } },
			dirs,
		);
		const requestsBefore = cluster.requests.length;

		const summary = await api.getProfile({ name: "modeler:Local" }, dirs);
		await api.getTopology(
			{ target: { profile: "modeler:connection-basic" } },
			dirs,
		);

		assert.strictEqual(summary.ref, "basic");
		assert.strictEqual(
			cluster.requests.slice(requestsBefore)[0].headers.authorization,
			`Basic ${Buffer.from("demo:secret-password").toString("base64")}`,
		);
	});

	test("once the Modeler imported its connections, the old copy is not offered", async () => {
		const dirs = createProfileDirs(cluster.baseUrl);
		const settingsPath = join(dirs.modelerDir, "settings.json");
		const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
		settings["connectionManagerPlugin.c8connectionsImported"] = true;
		writeFileSync(settingsPath, JSON.stringify(settings));
		await api.updateProfile(
			{ name: "basic", profile: { id: "connection-basic" } },
			dirs,
		);

		const refs = (await api.listProfiles({}, dirs)).items.map((i) => i.ref);
		const takenOver = await api.getProfile({ name: "modeler:Local" }, dirs);
		const deleted = api.getProfile({ name: "modeler:connection-cloud" }, dirs);

		assert.deepStrictEqual(refs, ["basic", "oauth"]);
		assert.strictEqual(takenOver.ref, "basic");
		await assert.rejects(deleted, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "profile-not-found");
			return true;
		});
	});

	test("updateProfile rejects an update that is not an object", async () => {
		const dirs = createProfileDirs(cluster.baseUrl);

		await assert.rejects(
			api.updateProfile({ name: "basic", profile: JSON.parse("null") }, dirs),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "invalid-input");
				assert.strictEqual(error.field, "profile");
				return true;
			},
		);
	});

	test("updateProfile keeps fields this version does not know", async () => {
		const dirs = createProfileDirs(cluster.baseUrl);
		const path = join(dirs.dataDir, "profiles.json");
		const file = JSON.parse(readFileSync(path, "utf-8"));
		file.profiles[0].futureField = "kept";
		writeFileSync(path, JSON.stringify(file));

		await api.updateProfile(
			{ name: "basic", profile: { name: "renamed", tenantId: null } },
			dirs,
		);

		const [stored] = JSON.parse(readFileSync(path, "utf-8")).profiles;
		assert.strictEqual(stored.name, "renamed");
		assert.strictEqual(stored.futureField, "kept");
		assert.strictEqual(stored.defaultTenantId, undefined);
	});

	test("removeProfile removes c8ctl profiles only", async () => {
		const dirs = createProfileDirs(cluster.baseUrl);
		const codeOf = (promise: Promise<unknown>) =>
			promise.then(
				() => assert.fail("expected the service to fail"),
				(error: unknown) => {
					assert.ok(api.isC8ctlError(error), String(error));
					return error.code;
				},
			);

		const removed = await api.removeProfile({ name: "basic" }, dirs);
		const again = await codeOf(api.removeProfile({ name: "basic" }, dirs));
		const modeler = await codeOf(
			api.removeProfile({ name: "modeler:Local" }, dirs),
		);

		assert.deepStrictEqual(removed, { name: "basic" });
		assert.strictEqual(again, "profile-not-found");
		assert.strictEqual(modeler, "invalid-input");
		assert.deepStrictEqual(
			(await api.listProfiles({}, dirs)).items.map((item) => item.ref),
			["oauth", "modeler:connection-basic", "modeler:connection-cloud"],
		);
	});

	test("profile changes do nothing after the host aborted", async () => {
		// given
		const dirs = createProfileDirs(cluster.baseUrl);
		const signal = AbortSignal.abort();
		const before = (await api.listProfiles({}, dirs)).items;

		// when
		const results = await Promise.allSettled([
			api.addProfile(
				{ profile: { name: "new", baseUrl: "http://localhost:8080/v2" } },
				{ ...dirs, signal },
			),
			api.updateProfile(
				{ name: "basic", profile: { baseUrl: "http://x/v2" } },
				{ ...dirs, signal },
			),
			api.removeProfile({ name: "basic" }, { ...dirs, signal }),
		]);

		// then
		assert.deepStrictEqual(
			results.map((result) =>
				result.status === "rejected" && api.isC8ctlError(result.reason)
					? result.reason.code
					: result.status,
			),
			["cancelled", "cancelled", "cancelled"],
		);
		assert.deepStrictEqual((await api.listProfiles({}, dirs)).items, before);
	});

	test("deploy rejects with `cancelled` when the host aborts during progress", async () => {
		const controller = new AbortController();

		const deployment = api.deploy(
			{ target: { profile: "embedded" }, paths: [createProject()] },
			{
				dataDir: createDataDir(cluster.baseUrl),
				signal: controller.signal,
				onProgress: (event) => {
					if (event.type === "progress" && event.phase === "deploy") {
						controller.abort();
					}
				},
			},
		);

		await assert.rejects(deployment, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "cancelled");
			return true;
		});
	});

	test("deploy rejects with `cancelled` when the host aborts the request in flight", async () => {
		const controller = new AbortController();
		cluster.holdNext("/deployments", () => controller.abort());

		const deployment = api.deploy(
			{ target: { profile: "embedded" }, paths: [createProject()] },
			{ dataDir: createDataDir(cluster.baseUrl), signal: controller.signal },
		);

		await assert.rejects(deployment, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "cancelled");
			return true;
		});
	});

	test("deploy rejects with `cancelled` when the host aborts the server check", async () => {
		const controller = new AbortController();
		cluster.holdNext("/topology", () => controller.abort());

		const deployment = api.deploy(
			{ target: { profile: "embedded" }, paths: [createProject()] },
			{ dataDir: createDataDir(cluster.baseUrl), signal: controller.signal },
		);

		await assert.rejects(deployment, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "cancelled");
			return true;
		});
	});

	test("createProcessInstance starts an exact definition at an element", async () => {
		const dataDir = createDataDir(cluster.baseUrl);
		const requestsBefore = cluster.requests.length;

		const created = await api.createProcessInstance(
			{
				target: { profile: "embedded" },
				processDefinitionKey: "2251799813685250",
				startInstructions: [{ elementId: "Task_1" }],
				runtimeInstructions: [
					{ type: "TERMINATE_PROCESS_INSTANCE", afterElementId: "Task_1" },
				],
			},
			{ dataDir },
		);

		assert.strictEqual(created.processInstanceKey, "2251799813690100");
		const [request] = cluster.requests.slice(requestsBefore);
		// The SDK adds the default tenant when the request has none.
		assert.deepStrictEqual(JSON.parse(request.body), {
			processDefinitionKey: "2251799813685250",
			startInstructions: [{ elementId: "Task_1" }],
			runtimeInstructions: [
				{ type: "TERMINATE_PROCESS_INSTANCE", afterElementId: "Task_1" },
			],
			tenantId: "<default>",
		});

		await assert.rejects(
			api.createProcessInstance(
				{ target: { profile: "embedded" } },
				{ dataDir },
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "invalid-input");
				return true;
			},
		);
	});

	test("evaluateExpression evaluates FEEL on the cluster", async () => {
		const dataDir = createDataDir(cluster.baseUrl);
		const requestsBefore = cluster.requests.length;

		const evaluation = await api.evaluateExpression(
			{
				target: { profile: "embedded" },
				expression: "a + 1",
				variables: { a: 41 },
			},
			{ dataDir },
		);

		assert.strictEqual(evaluation.result, 42);
		assert.deepStrictEqual(evaluation.warnings, []);
		const [request] = cluster.requests.slice(requestsBefore);
		const body = JSON.parse(request.body);
		assert.strictEqual(body.expression, "= a + 1");
		assert.deepStrictEqual(body.variables, { a: 41 });
	});

	test("task-testing searches query a process instance", async () => {
		const ctx = { dataDir: createDataDir(cluster.baseUrl) };
		const target: InternalApi.Target = { profile: "embedded" };
		const processInstanceKey = "2251799813690000";
		const requestsBefore = cluster.requests.length;

		const results = [
			await api.searchElementInstances({ target, processInstanceKey }, ctx),
			await api.searchMessageSubscriptions({ target, processInstanceKey }, ctx),
			await api.searchIncidents(
				{ target, processInstanceKey, includeCalled: true },
				ctx,
			),
		];

		assert.deepStrictEqual(
			results.map(({ items }) => items.length),
			[1, 1, 1],
		);
		assert.deepStrictEqual(
			cluster.requests.slice(requestsBefore).map((request) => {
				const { filter } = JSON.parse(request.body);
				return [new URL(request.url, cluster.baseUrl).pathname, filter];
			}),
			[
				["/v2/element-instances/search", { processInstanceKey }],
				["/v2/message-subscriptions/search", { processInstanceKey }],
				[
					`/v2/process-instances/${processInstanceKey}/incidents/search`,
					undefined,
				],
			],
		);
	});

	test("cluster variables and own authorizations serve a credential manager", async () => {
		const dataDir = createDataDir(cluster.baseUrl);
		const target = { profile: "embedded" };
		const requestsBefore = cluster.requests.length;

		const { items } = await api.searchClusterVariables(
			{ target, metadata: { kind: "CREDENTIAL" } },
			{ dataDir },
		);
		await api.updateClusterVariable(
			{ target, name: "API_KEY", tenant: "acme", value: { key: "x" } },
			{ dataDir },
		);
		const own = await api.searchAuthorizations(
			{ target, own: true, resourceType: "CLUSTER_VARIABLE" },
			{ dataDir },
		);

		assert.deepStrictEqual(
			items.map((v) => v.name),
			["API_KEY"],
		);
		const [search, update] = cluster.requests.slice(requestsBefore);
		assert.deepStrictEqual(JSON.parse(search.body).filter, {
			metadata: { kind: { $eq: "CREDENTIAL" } },
		});
		assert.ok(update.url.endsWith("/cluster-variables/tenants/acme/API_KEY"));
		assert.strictEqual(own.authorizationsEnabled, true);
		assert.deepStrictEqual(own.items[0]?.permissionTypes, ["READ", "UPDATE"]);

		await assert.rejects(
			api.createClusterVariable(
				{
					target,
					name: "API_KEY",
					value: {},
					metadata: JSON.parse('{"k":[]}'),
				},
				{ dataDir },
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "invalid-input");
				assert.strictEqual(error.field, "metadata");
				return true;
			},
		);
	});

	test("evaluateExpression reports a rejected expression as invalid input", async () => {
		await assert.rejects(
			api.evaluateExpression(
				{ target: { profile: "embedded" }, expression: "broken(" },
				{ dataDir: createDataDir(cluster.baseUrl) },
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "invalid-input");
				assert.strictEqual(error.field, "expression");
				assert.strictEqual(error.problem?.status, 400);
				return true;
			},
		);
	});

	test("evaluateExpression reports an invalid tenant as invalid input", async () => {
		await assert.rejects(
			api.evaluateExpression(
				{
					target: { profile: "embedded" },
					tenantId: "bad tenant!",
					expression: "1",
				},
				{ dataDir: createDataDir(cluster.baseUrl) },
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "invalid-input");
				assert.strictEqual(error.field, "tenantId");
				return true;
			},
		);
	});

	test("cluster services send nothing after the host aborted", async () => {
		const requestsBefore = cluster.requests.length;

		await assert.rejects(
			api.createProcessInstance(
				{
					target: { profile: "embedded" },
					processDefinitionId: PROCESS_ID,
				},
				{
					dataDir: createDataDir(cluster.baseUrl),
					signal: AbortSignal.abort(),
				},
			),
			(error: unknown) => {
				assert.ok(api.isC8ctlError(error));
				assert.strictEqual(error.code, "cancelled");
				return true;
			},
		);
		assert.strictEqual(cluster.requests.length, requestsBefore);
	});

	test("cluster services report a connect timeout as `connection-failed`", async () => {
		// given: the error the SDK throws when fetch times out connecting
		const timeout = Object.assign(new Error("Connect Timeout Error"), {
			code: "UND_ERR_CONNECT_TIMEOUT",
		});
		const sdkError = Object.assign(new Error("fetch failed"), {
			name: "NetworkSdkError",
			cause: new TypeError("fetch failed", { cause: timeout }),
		});
		const client = { getTopology: () => Promise.reject(sdkError) };
		// biome-ignore lint/plugin: test stub for CamundaClient with only the topology method
		const target = { client } as unknown as InternalApi.Target;

		// when
		const topology = api.getTopology({ target }, {});

		// then
		await assert.rejects(topology, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "connection-failed");
			return true;
		});
	});

	test("cluster services reject with `cancelled` when the host aborts the request in flight", async () => {
		const controller = new AbortController();
		cluster.holdNext("/incidents/search", () => controller.abort());

		const incidents = api.listIncidents(
			{ target: { profile: "embedded" } },
			{ dataDir: createDataDir(cluster.baseUrl), signal: controller.signal },
		);

		await assert.rejects(incidents, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "cancelled");
			return true;
		});
	});

	test("searches stop paging when the host aborts", async () => {
		// given
		const controller = new AbortController();
		let pages = 0;
		const client = {
			searchProcessDefinitions: async () => {
				pages++;
				if (pages === 2) controller.abort();
				return {
					items: [{ processDefinitionId: PROCESS_ID, version: pages }],
					page: { endCursor: `cursor-${pages}`, totalItems: 100 },
				};
			},
		};
		// biome-ignore lint/plugin: test stub for CamundaClient with only the searched method
		const target = { client } as unknown as InternalApi.Target;

		// when
		const search = api.searchProcessDefinitions(
			{ target },
			{ signal: controller.signal },
		);

		// then
		await assert.rejects(search, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "cancelled");
			return true;
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(pages, 2);
	});

	test("form lookups cancel the request when the host aborts", async () => {
		// given
		const controller = new AbortController();
		let cancelled = false;
		const client = {
			getUserTaskForm: () =>
				Object.assign(new Promise(() => {}), {
					cancel: () => {
						cancelled = true;
					},
				}),
		};
		// biome-ignore lint/plugin: test stub for CamundaClient with only the form method
		const target = { client } as unknown as InternalApi.Target;

		// when
		const form = api.getUserTaskForm(
			{ target, userTaskKey: "2251799813685251" },
			{ signal: controller.signal },
		);
		// Abort once the request is out (connecting yields first).
		await new Promise((resolve) => setImmediate(resolve));
		controller.abort();

		// then
		await assert.rejects(form, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "cancelled");
			return true;
		});
		assert.ok(cancelled, "the SDK request was not cancelled");
	});

	test("own authorization searches cancel the request when the host aborts", async () => {
		// given
		const controller = new AbortController();
		let cancelled = false;
		const client = {
			searchOwnAuthorizations: () =>
				Object.assign(new Promise(() => {}), {
					cancel: () => {
						cancelled = true;
					},
				}),
		};
		// biome-ignore lint/plugin: test stub for CamundaClient with only the searched method
		const target = { client } as unknown as InternalApi.Target;

		// when
		const search = api.searchAuthorizations(
			{ target, own: true },
			{ signal: controller.signal },
		);
		// Abort once the request is out (connecting yields first).
		await new Promise((resolve) => setImmediate(resolve));
		controller.abort();

		// then
		await assert.rejects(search, (error: unknown) => {
			assert.ok(api.isC8ctlError(error));
			assert.strictEqual(error.code, "cancelled");
			return true;
		});
		assert.ok(cancelled, "the SDK request was not cancelled");
	});
});
