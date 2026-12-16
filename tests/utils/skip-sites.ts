/**
 * Counts skip sites in test files for the skip-count ratchet (#668):
 * `{ skip: … }` / `{ todo: … }` options (shorthand `{ skip }` included) and
 * `.skip(` / `.todo(` calls (`test.skip(…)`, `t.skip(…)`, `describe.todo(…)`).
 * Options passed straight to a non-runner call are not counted, unless that
 * call's result is composed into a runner's arguments (inline or through a variable).
 * Comments, strings, template text and regex literals are not counted. The committed allow-list is `tests/unit/skip-sites.json`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript-compiler-api";

export const SKIP_SCAN_ROOTS = ["tests"];

const TEST_RUNNER_NAMES = new Set(["test", "it", "describe", "suite"]);
const TEST_RUNNER_MODIFIERS = new Set(["only", "skip", "todo"]);

function isCallable(node: ts.Node): node is ts.FunctionLikeDeclaration {
	return (
		ts.isFunctionDeclaration(node) ||
		ts.isFunctionExpression(node) ||
		ts.isArrowFunction(node)
	);
}

function callableName(node: ts.FunctionLikeDeclaration): string | undefined {
	if (
		(ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
		node.name
	) {
		return node.name.text;
	}
	if (
		node.parent &&
		ts.isVariableDeclaration(node.parent) &&
		ts.isIdentifier(node.parent.name)
	) {
		return node.parent.name.text;
	}
	return undefined;
}

function isRunnerCall(
	call: ts.CallExpression,
	runnerNames: ReadonlySet<string>,
): boolean {
	const expression = call.expression;
	if (ts.isIdentifier(expression)) return runnerNames.has(expression.text);
	if (!ts.isPropertyAccessExpression(expression)) return false;
	const member = expression.name.text;
	if (TEST_RUNNER_NAMES.has(member)) {
		return ts.isIdentifier(expression.expression);
	}
	return (
		TEST_RUNNER_MODIFIERS.has(member) &&
		ts.isIdentifier(expression.expression) &&
		runnerNames.has(expression.expression.text)
	);
}

function referencedRunner(call: ts.CallExpression): string | undefined {
	const expression = call.expression;
	if (ts.isIdentifier(expression)) return expression.text;
	if (!ts.isPropertyAccessExpression(expression)) return undefined;
	const member = expression.name.text;
	if (
		(TEST_RUNNER_NAMES.has(member) || TEST_RUNNER_MODIFIERS.has(member)) &&
		ts.isIdentifier(expression.expression)
	) {
		return TEST_RUNNER_MODIFIERS.has(member)
			? expression.expression.text
			: member;
	}
	return undefined;
}

function runnerNamesIn(source: ts.SourceFile): Set<string> {
	const runnerNames = new Set(TEST_RUNNER_NAMES);
	for (const statement of source.statements) {
		if (
			!ts.isImportDeclaration(statement) ||
			!ts.isStringLiteral(statement.moduleSpecifier) ||
			statement.moduleSpecifier.text !== "node:test" ||
			!statement.importClause?.namedBindings ||
			!ts.isNamedImports(statement.importClause.namedBindings)
		) {
			continue;
		}
		for (const element of statement.importClause.namedBindings.elements) {
			const imported = element.propertyName?.text ?? element.name.text;
			if (TEST_RUNNER_NAMES.has(imported)) runnerNames.add(element.name.text);
		}
	}

	const wrappers = new Set<string>();
	const callsByWrapper = new Map<string, Set<string>>();
	const collect = (node: ts.Node): void => {
		if (isCallable(node)) {
			const name = callableName(node);
			if (name) wrappers.add(name);
		}
		if (ts.isCallExpression(node)) {
			let owner = node.parent;
			while (owner && !isCallable(owner)) owner = owner.parent;
			const name = owner ? callableName(owner) : undefined;
			const target = referencedRunner(node);
			if (name && target) {
				const calls = callsByWrapper.get(name) ?? new Set<string>();
				calls.add(target);
				callsByWrapper.set(name, calls);
			}
		}
		ts.forEachChild(node, collect);
	};
	collect(source);

	let changed = true;
	while (changed) {
		changed = false;
		for (const name of wrappers) {
			if (runnerNames.has(name)) continue;
			if (
				[...(callsByWrapper.get(name) ?? [])].some((target) =>
					runnerNames.has(target),
				)
			) {
				runnerNames.add(name);
				changed = true;
			}
		}
	}
	return runnerNames;
}

function unwrappedExpression(expression: ts.Expression): ts.Expression {
	if (
		ts.isParenthesizedExpression(expression) ||
		ts.isAsExpression(expression) ||
		ts.isTypeAssertionExpression(expression) ||
		ts.isNonNullExpression(expression) ||
		ts.isSatisfiesExpression(expression)
	) {
		return unwrappedExpression(expression.expression);
	}
	return expression;
}

function directCallArgument(
	node: ts.ObjectLiteralExpression,
): ts.CallExpression | undefined {
	const expression = unwrappedExpression(node);
	const parent = expression.parent;
	if (
		ts.isCallExpression(parent) &&
		parent.arguments.some(
			(argument) => unwrappedExpression(argument) === expression,
		)
	) {
		return parent;
	}
	return undefined;
}

function identifiersOutsideCallables(node: ts.Node, out: Set<string>): void {
	if (isCallable(node)) return;
	if (ts.isIdentifier(node)) out.add(node.text);
	ts.forEachChild(node, (child) => identifiersOutsideCallables(child, out));
}

/** Variable names whose value reaches a runner call's arguments, directly or via other variables. */
function namesFlowingToRunners(
	source: ts.SourceFile,
	runnerNames: ReadonlySet<string>,
): Set<string> {
	const names = new Set<string>();
	const declarations: ts.VariableDeclaration[] = [];
	const collect = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && isRunnerCall(node, runnerNames)) {
			for (const argument of node.arguments) {
				identifiersOutsideCallables(argument, names);
			}
		}
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer
		) {
			declarations.push(node);
		}
		ts.forEachChild(node, collect);
	};
	collect(source);

	let changed = true;
	while (changed) {
		changed = false;
		for (const declaration of declarations) {
			if (
				!ts.isIdentifier(declaration.name) ||
				!declaration.initializer ||
				!names.has(declaration.name.text)
			) {
				continue;
			}
			const before = names.size;
			identifiersOutsideCallables(declaration.initializer, names);
			if (names.size !== before) changed = true;
		}
	}
	return names;
}

/**
 * Whether the value of `node` (e.g. `Object.assign({}, { skip: true })`) is
 * composed into a runner call's arguments, inline or through a variable.
 */
function flowsToRunner(
	node: ts.Expression,
	runnerNames: ReadonlySet<string>,
	flowingNames: ReadonlySet<string>,
): boolean {
	let current: ts.Node = node;
	while (current.parent) {
		const parent: ts.Node = current.parent;
		if (ts.isCallExpression(parent)) {
			if (!parent.arguments.some((argument) => argument === current)) {
				return false;
			}
			if (isRunnerCall(parent, runnerNames)) return true;
		} else if (ts.isVariableDeclaration(parent)) {
			return (
				parent.initializer === current &&
				ts.isIdentifier(parent.name) &&
				flowingNames.has(parent.name.text)
			);
		} else if (ts.isConditionalExpression(parent)) {
			if (parent.condition === current) return false;
		} else if (
			ts.isBinaryExpression(parent) &&
			parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
		) {
			return (
				parent.right === current &&
				ts.isIdentifier(parent.left) &&
				flowingNames.has(parent.left.text)
			);
		} else if (
			!ts.isParenthesizedExpression(parent) &&
			!ts.isAsExpression(parent) &&
			!ts.isTypeAssertionExpression(parent) &&
			!ts.isNonNullExpression(parent) &&
			!ts.isSatisfiesExpression(parent) &&
			!ts.isObjectLiteralExpression(parent) &&
			!ts.isPropertyAssignment(parent) &&
			!ts.isSpreadAssignment(parent) &&
			!ts.isSpreadElement(parent) &&
			!ts.isArrayLiteralExpression(parent) &&
			!ts.isBinaryExpression(parent)
		) {
			return false;
		}
		current = parent;
	}
	return false;
}

function optionPropertyName(name: ts.PropertyName): string | undefined {
	if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
	if (
		ts.isComputedPropertyName(name) &&
		ts.isStringLiteralLike(name.expression)
	) {
		return name.expression.text;
	}
	return undefined;
}

export function countSkipSites(source: string): number {
	const sourceFile = ts.createSourceFile(
		"skip-sites.test.ts",
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	const runnerNames = runnerNamesIn(sourceFile);
	const flowingNames = namesFlowingToRunners(sourceFile, runnerNames);
	let n = 0;
	const visit = (node: ts.Node): void => {
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			(node.expression.name.text === "skip" ||
				node.expression.name.text === "todo")
		) {
			n++;
		} else if (ts.isObjectLiteralExpression(node)) {
			const call = directCallArgument(node);
			const isOtherCall =
				call !== undefined &&
				!isRunnerCall(call, runnerNames) &&
				!flowsToRunner(call, runnerNames, flowingNames);
			if (!isOtherCall) {
				for (const member of node.properties) {
					if (
						(ts.isPropertyAssignment(member) ||
							ts.isShorthandPropertyAssignment(member)) &&
						(optionPropertyName(member.name) === "skip" ||
							optionPropertyName(member.name) === "todo")
					) {
						n++;
					}
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return n;
}

function listTestFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const abs = join(dir, entry);
		if (statSync(abs).isDirectory()) out.push(...listTestFiles(abs));
		else if (/\.test\.(?:ts|mjs|js)$/.test(entry)) out.push(abs);
	}
	return out;
}

/** Skip-site counts per test file (repo-relative, `/`-separated), non-zero only. */
export function scanSkipSites(root: string): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const scanRoot of SKIP_SCAN_ROOTS) {
		for (const abs of listTestFiles(join(root, scanRoot)).sort()) {
			const n = countSkipSites(readFileSync(abs, "utf8"));
			if (n > 0) counts[relative(root, abs).split(/[\\/]/).join("/")] = n;
		}
	}
	return counts;
}
