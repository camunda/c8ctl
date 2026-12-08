/**
 * Architectural guard: commands reach the cluster (and Hub) through
 * `src/services/`, never through an SDK client directly.
 *
 * A command (`src/commands/**`) must not create an SDK client or call an
 * SDK operation on one. Every SDK operation is a generated service
 * (`callOperation`, `callHubOperation`), and curated services add meaning
 * on top, so a command never needs the client: going through a service
 * gives it target resolution, `C8ctlError`s with stable codes and
 * cancellation, and keeps the CLI and other hosts on one path.
 *
 * AST-based, so operation names in comments and strings are ignored.
 */

import assert from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { operations as hubOperations } from "@camunda8/hub-api/operations";
import { operations as clusterOperations } from "@camunda8/orchestration-cluster-api/operations";
import ts from "typescript";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const COMMANDS_DIR = join(PROJECT_ROOT, "src", "commands");

/** Functions that create an SDK client. */
const CLIENT_FACTORIES: ReadonlySet<string> = new Set([
	"createClient",
	"createClientFromConfig",
	"createTargetClient",
	"createCamundaClient",
	"createHubApiClient",
	"createHubClient",
	"CamundaClient",
	"HubClient",
]);

/** Every SDK operation name: a client method that sends a request. */
const SDK_OPERATIONS: ReadonlySet<string> = new Set([
	...Object.keys(clusterOperations),
	...Object.keys(hubOperations),
]);

/**
 * Files allowed to hold an SDK client, and why. Keep this list short and
 * every entry explained.
 */
const ALLOW_LIST: Readonly<Record<string, string>> = {
	// The MCP proxy forwards an MCP client's own requests to the cluster's
	// MCP endpoint. It needs the client for the REST address and its auth
	// headers (an authenticated fetch), not for any SDK operation, and its
	// client logs to the MCP-safe stderr transport. It calls no operation.
	"src/commands/mcp-proxy.ts": "MCP proxy uses the client's auth only",
};

interface Violation {
	file: string;
	line: number;
	text: string;
}

/** Find SDK client creation and SDK operation calls in TypeScript source. */
export function findDirectSdkUse(
	fileName: string,
	source: string,
): Violation[] {
	const sf = ts.createSourceFile(
		fileName,
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	const found: Violation[] = [];
	const report = (node: ts.Node) => {
		const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
		found.push({ file: fileName, line: line + 1, text: node.getText(sf) });
	};
	const visit = (node: ts.Node) => {
		if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
			const callee = node.expression;
			if (ts.isIdentifier(callee) && CLIENT_FACTORIES.has(callee.text)) {
				report(node);
			} else {
				const name = ts.isPropertyAccessExpression(callee)
					? callee.name.text
					: ts.isElementAccessExpression(callee) &&
							ts.isStringLiteralLike(callee.argumentExpression)
						? callee.argumentExpression.text
						: undefined;
				if (
					name !== undefined &&
					(SDK_OPERATIONS.has(name) || CLIENT_FACTORIES.has(name))
				) {
					report(node);
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return found;
}

function listTsFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const abs = join(dir, entry.name);
		if (entry.isDirectory()) return listTsFiles(abs);
		return entry.name.endsWith(".ts") ? [abs] : [];
	});
}

const relative = (abs: string) =>
	abs
		.slice(PROJECT_ROOT.length + 1)
		.split(/[\\/]/)
		.join("/");

describe("architectural guard: commands reach the cluster through services", () => {
	const files = listTsFiles(COMMANDS_DIR);

	test("no command creates an SDK client or calls an SDK operation", () => {
		const violations = files
			.filter((abs) => !Object.hasOwn(ALLOW_LIST, relative(abs)))
			.flatMap((abs) =>
				findDirectSdkUse(relative(abs), readFileSync(abs, "utf8")),
			);
		assert.deepStrictEqual(
			violations,
			[],
			`Commands must call a service (e.g. callOperation from src/services/) instead of the SDK client:\n${violations
				.map((v) => `  ${v.file}:${v.line}  ${v.text}`)
				.join("\n")}`,
		);
	});

	test("every allow-listed file exists", () => {
		const present = new Set(files.map(relative));
		for (const file of Object.keys(ALLOW_LIST)) {
			assert.ok(present.has(file), `${file} is allow-listed but missing`);
		}
	});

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

	test("does not flag service calls", () => {
		const source = `
			await callOperation({ ...clusterInputOf(ctx), operation: "getTopology", input: undefined }, {});
			await searchIncidents(input, {});
		`;
		assert.deepStrictEqual(findDirectSdkUse("example.ts", source), []);
	});
});
