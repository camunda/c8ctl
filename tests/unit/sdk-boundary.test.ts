/**
 * Architectural guard: the cluster (and Hub) is reached through
 * `src/services/`, and services reach it through `callCluster`.
 *
 * 1. `src/commands`, `src/framework`, `src/utils` and `default-plugins` must
 *    not create an SDK client or call an SDK operation on one. Every SDK
 *    operation is a generated service (`callOperation`, `callHubOperation`),
 *    and curated services add meaning on top; going through a service gives
 *    target resolution, `C8ctlError`s with stable codes and cancellation.
 * 2. Outside the generated-operation modules, nothing calls a client method
 *    named at run time (`client[op](…)`, `Reflect.apply(client[op], …)`).
 * 3. In `src/services/**` SDK calls are expected, but every SDK operation
 *    call sits inside `callCluster(…)` (directly or via `fetchAllPages`).
 *
 * Rules 1 and 3 also catch an operation reached by indirection: a method
 * extracted, bound, destructured or passed to a helper
 * (`withRetry(client.getIncident, …)`), which would otherwise send the
 * request where no call-site scan sees it.
 *
 * Every exception is a `file + reason` allow-list entry. An entry that no
 * longer matches a violation fails the guard, so the lists only shrink.
 *
 * AST-based (see `tests/utils/sdk-boundary.ts`), so operation names in
 * comments and strings are ignored.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	findDirectSdkUse,
	findDynamicClientCalls,
	findUnwrappedSdkCalls,
	listSourceFiles,
	PROJECT_ROOT,
	relative,
	type Violation,
} from "../utils/sdk-boundary.ts";

type Scan = (fileName: string, source: string) => Violation[];

/** Allow-list: project-relative file → why it is exempt. */
type AllowList = Readonly<Record<string, string>>;

/**
 * Exempt only the violations of these kinds in an allow-listed file; the rest
 * of the file is still checked. Omitted: the whole file is exempt.
 */
type AllowedKinds = ReadonlyArray<NonNullable<Violation["kind"]>>;

const filesUnder = (...dirs: string[]) =>
	dirs.flatMap((dir) => listSourceFiles(join(PROJECT_ROOT, dir)));

/** Layers that must reach the cluster through a service. */
const NO_SDK_DIRS = [
	"src/commands",
	"src/framework",
	"src/utils",
	"default-plugins",
];

const DIRECT_SDK_ALLOW_LIST: AllowList = {
	// The MCP proxy forwards an MCP client's own requests to the cluster's
	// MCP endpoint. It needs the client for the REST address and its auth
	// headers (an authenticated fetch), not for any SDK operation, and its
	// client logs to the MCP-safe stderr transport. It calls no operation.
	"src/commands/mcp-proxy.ts": "MCP proxy uses the client's auth only",
	// Plugins have no `clusterInputOf(ctx)`: they create the client for the
	// profile they were given and pass it to a service as `{ client }`
	// (`evaluateExpression`). They call no SDK operation on it.
	"default-plugins/chat/c8ctl-plugin.ts":
		"creates the client for the MCP gateway's address and auth headers only",
	"default-plugins/feel/c8ctl-plugin.ts":
		"creates the client it passes to evaluateExpression as its target",
	"default-plugins/setup/c8ctl-plugin.ts":
		"creates the client it passes to createProcessInstance as its target",
};

/** Modules that dispatch an operation named at run time. */
const DYNAMIC_CALL_ALLOW_LIST: AllowList = {
	"src/services/operations.ts":
		"generated cluster services: dispatch any operation by name",
	"src/services/hub-operations.ts":
		"generated Hub services: dispatch any operation by name",
	"src/services/console-operations.ts":
		"generated Console services: dispatch any operation by name",
	"src/core/client-call.ts":
		"generic client call helper behind sendClientCall (wrapped in callCluster)",
};

const UNWRAPPED_CALL_ALLOW_LIST: AllowList = {
	// Two deliberate exceptions (see https://github.com/camunda/c8ctl/issues/986):
	// `checkServerSupportsExtensions` calls `getTopology` through `withAbort`
	// and returns `false` on any error, and `deploy` calls `createDeployment`
	// with its own `CancelablePromise.cancel()` on abort and its own error
	// classification (`classifyDeploymentError`). Moving them under
	// `callCluster` must not change deploy behaviour; see also
	// https://github.com/camunda/c8ctl/issues/979.
	"src/services/deploy.ts":
		"topology probe falls back to false; createDeployment has its own cancellation and error classification",
};

interface Rule {
	name: string;
	files: string[];
	scan: Scan;
	allow: AllowList;
	/** Kinds an allow-list entry exempts; omitted = every violation. */
	allowedKinds?: AllowedKinds;
	advice: string;
}

const RULES: Rule[] = [
	{
		name: "no SDK client creation or SDK operation call outside services",
		files: filesUnder(...NO_SDK_DIRS),
		scan: findDirectSdkUse,
		allow: DIRECT_SDK_ALLOW_LIST,
		// The exceptions justify creating a client, never calling an SDK
		// operation on it: those calls are still flagged in allow-listed files.
		allowedKinds: ["factory"],
		advice:
			"Call a service (e.g. callOperation from src/services/) instead of the SDK client",
	},
	{
		name: "no call through a non-literal client member outside generated operations",
		files: filesUnder("src", "default-plugins"),
		scan: findDynamicClientCalls,
		allow: DYNAMIC_CALL_ALLOW_LIST,
		advice:
			"Use callOperationByName / callHubOperation for an operation named at run time",
	},
	{
		name: "every SDK operation call in a service sits inside callCluster",
		files: filesUnder("src/services"),
		scan: findUnwrappedSdkCalls,
		allow: UNWRAPPED_CALL_ALLOW_LIST,
		advice:
			"Wrap the request in callCluster(() => …, ctx) so failures become C8ctlErrors and ctx.signal cancels it",
	},
];

const scanFile = (scan: Scan, abs: string) =>
	scan(relative(abs), readFileSync(abs, "utf8"));

/** Whether an allow-list entry for `file` exempts violation `v`. */
const isAllowed = (rule: Rule, file: string, v: Violation) =>
	Object.hasOwn(rule.allow, file) &&
	(rule.allowedKinds === undefined ||
		(v.kind !== undefined && rule.allowedKinds.includes(v.kind)));

describe("architectural guard: SDK boundary", () => {
	for (const rule of RULES) {
		describe(rule.name, () => {
			test("holds on the current tree", () => {
				const violations = rule.files
					.flatMap((abs) => scanFile(rule.scan, abs))
					.filter((v) => !isAllowed(rule, v.file, v));
				assert.deepStrictEqual(
					violations,
					[],
					`${rule.advice}:\n${violations
						.map((v) => `  ${v.file}:${v.line}  ${v.text}`)
						.join("\n")}`,
				);
			});

			test("every allow-list entry is still needed (the list only shrinks)", () => {
				const byPath = new Map(rule.files.map((abs) => [relative(abs), abs]));
				for (const [file, reason] of Object.entries(rule.allow)) {
					assert.ok(reason.trim().length > 0, `${file} needs a reason`);
					const abs = byPath.get(file);
					assert.ok(abs, `${file} is allow-listed but missing: remove it`);
					assert.ok(
						scanFile(rule.scan, abs).some((v) => isAllowed(rule, file, v)),
						`${file} is allow-listed but no longer violates the rule: remove it`,
					);
				}
			});
		});
	}

	test("the scanned trees are not empty", () => {
		for (const dir of [...NO_SDK_DIRS, "src/services"]) {
			assert.ok(filesUnder(dir).length > 0, `${dir} has no source files`);
		}
	});
});

describe("findDirectSdkUse", () => {
	test("flags a command that calls the SDK client directly", () => {
		const source = `
			// client.searchIncidents() in a comment is fine
			const note = "client.getTopology()";
			export async function handler(ctx) {
				const client = createClient(ctx.profile);
				await ctx.client.searchIncidents({});
				return client.getTopology();
			}
		`;
		assert.deepStrictEqual(
			findDirectSdkUse("example.ts", source).map((v) => v.text),
			[
				"createClient(ctx.profile)",
				"ctx.client.searchIncidents({})",
				"client.getTopology()",
			],
		);
	});

	test("flags SDK calls through literal bracket access", () => {
		const source = `
			await ctx.client["searchIncidents"]({});
			await client[\`getTopology\`]();
			const sdk = sdk["createCamundaClient"]();
		`;
		assert.deepStrictEqual(
			findDirectSdkUse("example.ts", source).map((v) => v.text),
			[
				'ctx.client["searchIncidents"]({})',
				"client[`getTopology`]()",
				'sdk["createCamundaClient"]()',
			],
		);
	});

	test("flags SDK use in a JavaScript plugin", () => {
		const source = `
			export const commands = {
				async run() { return globalThis.c8ctl.createClient().getTopology(); },
			};
		`;
		assert.deepStrictEqual(
			findDirectSdkUse("c8ctl-plugin.js", source).map((v) => v.text),
			[
				"globalThis.c8ctl.createClient().getTopology()",
				"globalThis.c8ctl.createClient()",
			],
		);
	});

	test("tags client creation and SDK operations by kind", () => {
		const source = `
			const client = createClient(profile);
			await client.createProcessInstance({});
		`;
		assert.deepStrictEqual(
			findDirectSdkUse("c8ctl-plugin.ts", source).map((v) => v.kind),
			["factory", "operation"],
		);
	});

	test("flags SDK operations reached through helpers or indirection", () => {
		const source = `
			const op = ctx.client.getTopology;
			await client.searchIncidents.call(client, {});
			await withRetry(client.getIncident, key);
			const { createProcessInstance, getTopology: topo } = client;
			const bound = client["getTopology"].bind(client);
			const { ["getIncident"]: inc } = client;
			({ getTopology: op2 } = client);
			({ searchIncidents } = client);
			[{ getIncident: g }] = [client];
		`;
		assert.deepStrictEqual(
			findDirectSdkUse("example.ts", source).map((v) => v.text),
			[
				"ctx.client.getTopology",
				"client.searchIncidents",
				"client.getIncident",
				"createProcessInstance",
				"getTopology: topo",
				'client["getTopology"]',
				'["getIncident"]: inc',
				"getTopology: op2",
				"searchIncidents",
				"getIncident: g",
			],
		);
	});

	test("does not flag assigning or typeof-checking an operation member", () => {
		const source = `
			mock.getTopology = async () => ({});
			if (typeof client.getTopology === "function") {}
			if (typeof (client.getTopology) === "function") {}
			(mock.getTopology) = async () => ({});
			delete (mock.getTopology);
			(client.getTopology)();
		`;
		assert.deepStrictEqual(
			findDirectSdkUse("example.ts", source).map((v) => v.text),
			["(client.getTopology)()"],
		);
	});

	test("does not flag non-request member uses", () => {
		const source = `
			mock.getTopology = async () => ({});
		`;
		assert.deepStrictEqual(findDirectSdkUse("example.ts", source), []);
	});

	test("does not flag service calls", () => {
		const source = `
			await callOperation({ ...clusterInputOf(ctx), operation: "getTopology", input: undefined }, {});
			await searchIncidents(input, {});
		`;
		assert.deepStrictEqual(findDirectSdkUse("example.ts", source), []);
	});
});

describe("findDynamicClientCalls", () => {
	test("flags calls through a non-literal client member", () => {
		const source = `
			await client[op](input);
			await ctx.client[name].call(ctx.client, input);
			await Reflect.apply(hubClient[input.operation], hubClient, [input]);
		`;
		assert.deepStrictEqual(
			findDynamicClientCalls("example.ts", source).map((v) => v.text),
			[
				"client[op](input)",
				"ctx.client[name].call(ctx.client, input)",
				"Reflect.apply(hubClient[input.operation], hubClient, [input])",
			],
		);
	});

	test("does not flag literal access or non-client lookups", () => {
		const source = `
			await client["getTopology"]();
			handlers[name](input);
			Reflect.apply(fn, undefined, []);
		`;
		assert.deepStrictEqual(findDynamicClientCalls("example.ts", source), []);
	});
});

describe("findUnwrappedSdkCalls", () => {
	test("flags an SDK call outside callCluster", () => {
		const source = `
			export async function getIncident(input, ctx) {
				const { client } = await connect(input.target, ctx);
				return client.getIncident({ incidentKey: input.key });
			}
		`;
		assert.deepStrictEqual(
			findUnwrappedSdkCalls("example.ts", source).map((v) => v.text),
			["client.getIncident({ incidentKey: input.key })"],
		);
	});

	test("accepts SDK calls inside callCluster, directly or via fetchAllPages", () => {
		const source = `
			export async function getIncident(input, ctx) {
				const { client } = await connect(input.target, ctx);
				return callCluster(() => client.getIncident({ incidentKey: input.key }), ctx);
			}
			export async function listIncidents(input, ctx) {
				const { client } = await connect(input.target, ctx);
				return callCluster(
					(signal) => fetchAllPages((page) => client.searchIncidents(page), input.limit, signal),
					ctx,
				);
			}
		`;
		assert.deepStrictEqual(findUnwrappedSdkCalls("example.ts", source), []);
	});

	test("flags SDK calls evaluated eagerly in a wrapper's arguments", () => {
		const source = `
			const makeRequest = (pending) => () => pending;
			callCluster(makeRequest(client.getTopology()), ctx);
			callCluster(() => x, client.getTopology());
			callHub(makeRequest(client[op](x)), ctx);
		`;
		assert.deepStrictEqual(
			findUnwrappedSdkCalls("example.ts", source).map((v) => v.text),
			["client.getTopology()", "client.getTopology()", "client[op](x)"],
		);
	});

	test("flags unwrapped dynamic dispatch and client call helpers", () => {
		const source = `
			export async function callOperation(input, ctx) {
				const { client } = await connect(input.target, ctx);
				await Reflect.apply(client[input.operation], client, [input.input]);
				await client[input.operation](input.input);
				await client[input.operation].call(client, input.input);
				return invokeClientCall(client, call);
			}
		`;
		assert.deepStrictEqual(
			findUnwrappedSdkCalls("example.ts", source).map((v) => v.text),
			[
				"Reflect.apply(client[input.operation], client, [input.input])",
				"client[input.operation](input.input)",
				"client[input.operation].call(client, input.input)",
				"invokeClientCall(client, call)",
			],
		);
	});

	test("flags an SDK operation handed to a helper outside callCluster", () => {
		const source = `
			const send = client.getIncident.bind(client);
			const { searchIncidents } = client;
			callCluster(() => send(key), ctx);
			callCluster(() => client.getTopology.call(client), ctx);
			callCluster(() => Reflect.apply(client.getTopology, client, []), ctx);
			const { ["getTopology"]: topo } = client;
			const esc = await callCluster(async () => client.getTopology.bind(client), ctx);
			callCluster(async () => { const { searchIncidents: s } = client; return s; }, ctx);
			callCluster(() => (client.getTopology)(), ctx);
			callCluster(() => { let op; ({ getTopology: op } = client); return op.call(client); }, ctx);
			const later = await callCluster(async () => () => client.getTopology.call(client), ctx);
			const later2 = await callCluster(async () => () => client.getIncident(key), ctx);
			callCluster(() => (client.getTopology.call)(client), ctx);
			callCluster((signal) => fetchAllPages((page) => client.searchIncidents.call(client, page), signal), ctx);
			callCluster(() => (async () => client.getTopology())(), ctx);
			callCluster(() => (function () { return client.getTopology(); })(), ctx);
			const send2 = await callCluster(async () => Promise.resolve(() => client.getTopology.call(client)), ctx);
			callCluster(async () => { setTimeout(() => client.getIncident(key), 0); }, ctx);
			callCluster(() => unknownHelper(() => client.getTopology()), ctx);
			callCluster(() => (function* () { yield client.getTopology(); })(), ctx);
		`;
		assert.deepStrictEqual(
			findUnwrappedSdkCalls("example.ts", source).map((v) => v.text),
			[
				"client.getIncident",
				"searchIncidents",
				'["getTopology"]: topo',
				"client.getTopology",
				"searchIncidents: s",
				"getTopology: op",
				"client.getTopology",
				"client.getIncident(key)",
				"client.getTopology",
				"client.getIncident(key)",
				"client.getTopology()",
				"client.getTopology()",
			],
		);
	});

	test("flags invocations whose promise is discarded inside callCluster", () => {
		const source = `
			callCluster(async () => { void (async () => { await barrier; return client.getTopology(); })(); }, ctx);
			callCluster(async (signal) => { fetchAllPages((page) => client.searchIncidents(page), signal); }, ctx);
			callCluster(async () => { const p = (async () => client.getIncident(key))(); }, ctx);
			callCluster(() => { (() => { client.getTopology(); })(); }, ctx);
			callCluster(async () => { (function () { return client.getIncident(key); })(); }, ctx);
		`;
		assert.deepStrictEqual(
			findUnwrappedSdkCalls("example.ts", source).map((v) => v.text),
			[
				"client.getTopology()",
				"client.searchIncidents(page)",
				"client.getIncident(key)",
				"client.getTopology()",
				"client.getIncident(key)",
			],
		);
	});

	test("accepts async invocations that are awaited or returned inside callCluster", () => {
		const source = `
			callCluster(async () => { return await (async () => client.getTopology())(); }, ctx);
			callCluster(async (signal) => { return fetchAllPages((page) => client.searchIncidents(page), signal); }, ctx);
			callCluster(async () => { await (async () => client.getIncident(key))(); }, ctx);
			callCluster(() => (() => client.getTopology())(), ctx);
		`;
		assert.deepStrictEqual(findUnwrappedSdkCalls("example.ts", source), []);
	});

	test("accepts dynamic dispatch inside callCluster or callHub", () => {
		const source = `
			callCluster(() => invokeClientCall(client, call), ctx);
			callCluster(() => Reflect.apply(client[op], client, [x]), ctx);
			callHub(() => Promise.resolve(Reflect.apply(client[op], client, [x])), ctx);
		`;
		assert.deepStrictEqual(findUnwrappedSdkCalls("example.ts", source), []);
	});
});
