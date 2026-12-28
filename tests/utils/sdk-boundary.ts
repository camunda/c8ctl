/**
 * AST scans behind the SDK boundary guard
 * (`tests/unit/sdk-boundary.test.ts`).
 *
 * Three rules:
 *
 * - `findDirectSdkUse`: SDK client creation and SDK operation calls. Applied to
 *   the layers that must reach the cluster through `src/services/`
 *   (`src/commands`, `src/framework`, `src/utils`, `default-plugins`).
 * - `findDynamicClientCalls`: calls through a non-literal member of a client
 *   (`client[op](…)`, `Reflect.apply(client[op], …)`). Only the generated
 *   operation modules may dispatch an operation named at run time.
 * - `findUnwrappedSdkCalls`: in `src/services/**`, every request (an SDK
 *   operation call, a dynamic client dispatch, or `invokeClientCall`) must
 *   sit inside `callCluster(…)` (`callHub(…)` for the Hub API) so failures become `C8ctlError`s and
 *   `ctx.signal` cancels it.
 *
 * `findDirectSdkUse` and `findUnwrappedSdkCalls` also flag an SDK operation
 * reached by indirection (`isSdkOperationReference`): a method extracted or
 * destructured from a client, or passed to a helper, which could otherwise
 * send the request where neither scan sees a call.
 *
 * AST-based, so operation names in comments and strings are ignored.
 */

import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { operations as consoleOperations } from "@camunda8/console-api/operations";
import { operations as hubOperations } from "@camunda8/hub-api/operations";
import { operations as clusterOperations } from "@camunda8/orchestration-cluster-api/operations";
import ts from "typescript-compiler-api";

export const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");

/** Functions that create an SDK client. */
export const CLIENT_FACTORIES: ReadonlySet<string> = new Set([
	"createClient",
	"createClientFromConfig",
	"createTargetClient",
	"createCamundaClient",
	"createHubApiClient",
	"createHubClient",
	"createConsoleApiClient",
	"createConsoleClient",
	"CamundaClient",
	"HubClient",
]);

/** Every SDK operation name: a client method that sends a request. */
export const SDK_OPERATIONS: ReadonlySet<string> = new Set([
	...Object.keys(clusterOperations),
	...Object.keys(hubOperations),
	...Object.keys(consoleOperations),
]);

export interface Violation {
	file: string;
	line: number;
	text: string;
	/** `factory` for client creation, `operation` for an SDK request. */
	kind?: "factory" | "operation";
}

function parse(fileName: string, source: string): ts.SourceFile {
	const kind = /\.[cm]?js$/.test(fileName)
		? ts.ScriptKind.JS
		: ts.ScriptKind.TS;
	return ts.createSourceFile(
		fileName,
		source,
		ts.ScriptTarget.Latest,
		true,
		kind,
	);
}

function reporter(sf: ts.SourceFile, found: Violation[]) {
	return (node: ts.Node, kind?: Violation["kind"]) => {
		const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
		found.push({
			file: sf.fileName,
			line: line + 1,
			text: node.getText(sf),
			...(kind ? { kind } : {}),
		});
	};
}

/** The member name a call goes through, when it is written literally. */
function literalMemberName(callee: ts.Expression): string | undefined {
	if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
	if (
		ts.isElementAccessExpression(callee) &&
		ts.isStringLiteralLike(callee.argumentExpression)
	) {
		return callee.argumentExpression.text;
	}
	return undefined;
}

function isSdkOperationCall(node: ts.CallExpression): boolean {
	const name = literalMemberName(skipParens(node.expression));
	return name !== undefined && SDK_OPERATIONS.has(name);
}

/**
 * An SDK operation reached by indirection rather than called in place: a
 * method extracted from a client (`const op = client.getTopology`,
 * `client.getTopology.call(client)`, `helper(client.getTopology)`) or
 * destructured from one (`const { getTopology } = client`). Such a reference
 * lets a helper send the request later, out of sight of the call-site scans.
 */
function isSdkOperationReference(node: ts.Node): boolean {
	if (
		ts.isPropertyAccessExpression(node) ||
		(ts.isElementAccessExpression(node) &&
			ts.isStringLiteralLike(node.argumentExpression))
	) {
		const name = literalMemberName(node);
		if (name === undefined || !SDK_OPERATIONS.has(name)) return false;
		// Look through parentheses: `(client.getTopology)()` and
		// `typeof (client.getTopology)` are judged by their real context.
		let outer: ts.Node = node;
		while (ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
		const parent = outer.parent;
		// Called in place: reported as the call itself.
		if (ts.isCallExpression(parent) && parent.expression === outer)
			return false;
		if (ts.isNewExpression(parent) && parent.expression === outer) return false;
		// `x.getTopology = …` / `delete x.getTopology` is not an SDK request.
		if (
			ts.isBinaryExpression(parent) &&
			parent.left === outer &&
			parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
		) {
			return false;
		}
		if (ts.isDeleteExpression(parent) || ts.isTypeOfExpression(parent)) {
			return false;
		}
		return true;
	}
	if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
		const key = node.propertyName ?? node.name;
		const literalKey = ts.isComputedPropertyName(key)
			? skipParens(key.expression)
			: key;
		const name =
			ts.isIdentifier(literalKey) || ts.isStringLiteralLike(literalKey)
				? literalKey.text
				: undefined;
		return name !== undefined && SDK_OPERATIONS.has(name);
	}
	// Destructuring assignment: `({ getTopology: op } = client)`.
	if (
		(ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
		ts.isObjectLiteralExpression(node.parent) &&
		isAssignmentTarget(node.parent)
	) {
		const key = node.name;
		const literalKey = ts.isComputedPropertyName(key)
			? skipParens(key.expression)
			: key;
		const name =
			ts.isIdentifier(literalKey) || ts.isStringLiteralLike(literalKey)
				? literalKey.text
				: undefined;
		return name !== undefined && SDK_OPERATIONS.has(name);
	}
	return false;
}

/**
 * Whether an object literal is the target of a destructuring assignment:
 * the left of `=`, a `for (… of …)` initializer, or nested in such a target.
 */
function isAssignmentTarget(node: ts.Expression): boolean {
	let outer: ts.Node = node;
	for (;;) {
		const parent = outer.parent;
		if (ts.isParenthesizedExpression(parent)) {
			outer = parent;
		} else if (
			(ts.isPropertyAssignment(parent) && parent.initializer === outer) ||
			ts.isShorthandPropertyAssignment(parent) ||
			ts.isSpreadAssignment(parent) ||
			ts.isSpreadElement(parent)
		) {
			outer = parent.parent;
		} else if (ts.isArrayLiteralExpression(parent)) {
			outer = parent;
		} else if (
			ts.isBinaryExpression(parent) &&
			parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			parent.left === outer
		) {
			return true;
		} else if (ts.isBinaryExpression(parent) && parent.left === outer) {
			// Default value in a nested target: `{ a: { b } = {} }`.
			outer = parent;
		} else {
			return (
				(ts.isForOfStatement(parent) || ts.isForInStatement(parent)) &&
				parent.initializer === outer
			);
		}
	}
}

/** Find SDK client creation and SDK operation calls. */
export function findDirectSdkUse(
	fileName: string,
	source: string,
): Violation[] {
	const sf = parse(fileName, source);
	const found: Violation[] = [];
	const report = reporter(sf, found);
	const visit = (node: ts.Node) => {
		if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
			const callee = skipParens(node.expression);
			if (ts.isIdentifier(callee) && CLIENT_FACTORIES.has(callee.text)) {
				report(node, "factory");
			} else {
				const name = literalMemberName(callee);
				if (name !== undefined && CLIENT_FACTORIES.has(name)) {
					report(node, "factory");
				} else if (name !== undefined && SDK_OPERATIONS.has(name)) {
					report(node, "operation");
				}
			}
		} else if (isSdkOperationReference(node)) {
			report(node, "operation");
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return found;
}

/** `x[expr]` where `expr` is not a literal and `x` names a client. */
function isDynamicClientAccess(node: ts.Expression): boolean {
	const inner = skipParens(node);
	if (!ts.isElementAccessExpression(inner)) return false;
	const arg = inner.argumentExpression;
	if (ts.isStringLiteralLike(arg) || ts.isNumericLiteral(arg)) return false;
	const target = skipParens(inner.expression);
	const name = ts.isIdentifier(target)
		? target.text
		: ts.isPropertyAccessExpression(target)
			? target.name.text
			: undefined;
	return name !== undefined && /client$/i.test(name);
}

function skipParens(node: ts.Expression): ts.Expression {
	let n = node;
	while (ts.isParenthesizedExpression(n)) n = n.expression;
	return n;
}

/**
 * Find calls through a non-literal client member: `client[op](…)`,
 * `client[op].call(…)`, `Reflect.apply(client[op], …)`.
 */
export function findDynamicClientCalls(
	fileName: string,
	source: string,
): Violation[] {
	const sf = parse(fileName, source);
	const found: Violation[] = [];
	const report = reporter(sf, found);
	const visit = (node: ts.Node) => {
		if (ts.isCallExpression(node)) {
			const callee = skipParens(node.expression);
			const viaMethod =
				ts.isPropertyAccessExpression(callee) &&
				["call", "apply", "bind"].includes(callee.name.text) &&
				isDynamicClientAccess(callee.expression);
			const viaReflect =
				ts.isPropertyAccessExpression(callee) &&
				ts.isIdentifier(callee.expression) &&
				callee.expression.text === "Reflect" &&
				callee.name.text === "apply" &&
				node.arguments.length > 0 &&
				isDynamicClientAccess(node.arguments[0]);
			if (isDynamicClientAccess(callee) || viaMethod || viaReflect) {
				report(node);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return found;
}

/**
 * The wrappers that turn failures into `C8ctlError`s and honour
 * `ctx.signal`: `callCluster` for the cluster, `callHub` for the Hub API.
 */
const REQUEST_WRAPPERS: ReadonlySet<string> = new Set([
	"callCluster",
	"callHub",
	"callConsole",
]);

/** Helpers that send a request through a client (`src/core/client-call.ts`). */
const CLIENT_CALL_HELPERS: ReadonlySet<string> = new Set(["invokeClientCall"]);

/**
 * A call that sends a request: a literal SDK operation, a dynamic client
 * dispatch (`client[op](…)`, `Reflect.apply(client[op], …)`), or a client
 * call helper (`invokeClientCall(client, call)`).
 */
function isRequestCall(node: ts.CallExpression): boolean {
	if (isSdkOperationCall(node)) return true;
	const callee = skipParens(node.expression);
	if (ts.isIdentifier(callee) && CLIENT_CALL_HELPERS.has(callee.text)) {
		return true;
	}
	if (isDynamicClientAccess(callee)) return true;
	if (
		ts.isPropertyAccessExpression(callee) &&
		["call", "apply"].includes(callee.name.text) &&
		isDynamicClientAccess(callee.expression)
	) {
		return true;
	}
	return (
		ts.isPropertyAccessExpression(callee) &&
		ts.isIdentifier(callee.expression) &&
		callee.expression.text === "Reflect" &&
		callee.name.text === "apply" &&
		node.arguments.length > 0 &&
		isDynamicClientAccess(node.arguments[0])
	);
}

/**
 * Whether `node` is inside the request callback (the function literal passed
 * as the first argument) of a request wrapper. A call evaluated eagerly in
 * the wrapper's arguments (`callCluster(make(client.op()), ctx)`) starts
 * before the wrapper's cancellation check and error handling, so it does not
 * count.
 */
function insideCallCluster(node: ts.Node): boolean {
	let child: ts.Node = node;
	for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
		if (
			ts.isCallExpression(n) &&
			ts.isIdentifier(n.expression) &&
			REQUEST_WRAPPERS.has(n.expression.text) &&
			n.arguments[0] === child &&
			(ts.isArrowFunction(child) || ts.isFunctionExpression(child))
		) {
			return true;
		}
		// A nested function only runs inside the wrapper when it is invoked
		// immediately or handed to a helper that awaits it
		// (`fetchAllPages(() => …)`). Any other function (returned, stored,
		// deferred, a method) can escape and run later.
		if (ts.isFunctionLike(child) && !isCallbackArgument(child)) return false;
		child = n;
	}
	return false;
}

/**
 * Helpers known to call and await their callback before they return, so a
 * request sent from it stays inside the wrapper: `fetchAllPages` and
 * `withAbort` (`src/core/client.ts`), `formOrNull` (`src/services/forms.ts`).
 * Any other callee (`Promise.resolve`, `setTimeout`, an unknown helper) may
 * keep the function and run it after the wrapper has finished.
 */
const AWAITED_CALLBACK_HELPERS: ReadonlySet<string> = new Set([
	"fetchAllPages",
	"withAbort",
	"formOrNull",
]);

/**
 * Whether a function runs, and is awaited, inside the code that encloses it:
 * it is invoked immediately (`(async () => …)()`), or passed directly as an
 * argument to a helper in `AWAITED_CALLBACK_HELPERS`. A generator is never
 * treated as run in place: calling it only creates an iterator.
 */
function isCallbackArgument(fn: ts.Node): boolean {
	if (
		(ts.isFunctionExpression(fn) || ts.isFunctionDeclaration(fn)) &&
		fn.asteriskToken
	) {
		return false;
	}
	let outer: ts.Node = fn;
	while (ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
	const parent = outer.parent;
	if (!ts.isCallExpression(parent)) return false;
	if (parent.expression === outer) {
		// An invoked function's result must be awaited or returned, whether it
		// is async or not: a synchronous function can start a request and
		// discard its promise (`(() => { client.op(); })()`), so the request
		// runs on after the wrapper settles, outside its cancellation and
		// error mapping.
		return isPromiseConsumed(parent);
	}
	const callee = skipParens(parent.expression);
	return (
		ts.isIdentifier(callee) &&
		AWAITED_CALLBACK_HELPERS.has(callee.text) &&
		parent.arguments.some((a) => a === outer) &&
		isPromiseConsumed(parent)
	);
}

/**
 * Whether a call's promise is awaited or returned (`await f()`,
 * `return f()`, `() => f()`), so the enclosing code does not settle before
 * it. A discarded promise (`void f()`, `f();`, stored in a variable) lets the
 * work continue after the request wrapper has finished.
 */
function isPromiseConsumed(call: ts.CallExpression): boolean {
	let outer: ts.Node = call;
	while (ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
	const parent = outer.parent;
	return (
		ts.isAwaitExpression(parent) ||
		ts.isReturnStatement(parent) ||
		(ts.isArrowFunction(parent) && parent.body === outer)
	);
}

/**
 * Whether an SDK operation reference sends its request right where it
 * stands: `client.op.call(…)`, `client.op.apply(…)` or
 * `Reflect.apply(client.op, …)`. Any other reference (`.bind`, a bare value,
 * destructuring) can escape a request wrapper's callback and run later,
 * outside its cancellation and error mapping.
 */
function isInvokedInPlace(node: ts.Node): boolean {
	let outer: ts.Node = node;
	while (ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
	const parent = outer.parent;
	if (
		ts.isPropertyAccessExpression(parent) &&
		parent.expression === outer &&
		["call", "apply"].includes(parent.name.text)
	) {
		// `(client.op.call)(client)` invokes the same way.
		let callee: ts.Node = parent;
		while (ts.isParenthesizedExpression(callee.parent)) callee = callee.parent;
		return (
			ts.isCallExpression(callee.parent) && callee.parent.expression === callee
		);
	}
	return (
		ts.isCallExpression(parent) &&
		parent.arguments[0] === outer &&
		ts.isPropertyAccessExpression(parent.expression) &&
		ts.isIdentifier(parent.expression.expression) &&
		parent.expression.expression.text === "Reflect" &&
		parent.expression.name.text === "apply"
	);
}

/**
 * Find SDK operation calls that do not sit inside `callCluster(…)`
 * (directly, or through `fetchAllPages` inside it).
 */
export function findUnwrappedSdkCalls(
	fileName: string,
	source: string,
): Violation[] {
	const sf = parse(fileName, source);
	const found: Violation[] = [];
	const report = reporter(sf, found);
	const visit = (node: ts.Node) => {
		if (
			ts.isCallExpression(node) && isRequestCall(node)
				? !insideCallCluster(node)
				: isSdkOperationReference(node) &&
					!(insideCallCluster(node) && isInvokedInPlace(node))
		) {
			report(node);
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return found;
}

const SOURCE_FILE = /\.(ts|js|mjs|cjs)$/;

/** Source files under `dir`, as absolute paths; skips `node_modules`. */
export function listSourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		if (entry.name === "node_modules") return [];
		const abs = join(dir, entry.name);
		if (entry.isDirectory()) return listSourceFiles(abs);
		return SOURCE_FILE.test(entry.name) && !entry.name.endsWith(".d.ts")
			? [abs]
			: [];
	});
}

/** A project-relative, `/`-separated path. */
export const relative = (abs: string): string =>
	abs
		.slice(PROJECT_ROOT.length + 1)
		.split(/[\\/]/)
		.join("/");
