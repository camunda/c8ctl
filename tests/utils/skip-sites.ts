/**
 * Counts skip sites in test files for the skip-count ratchet (#668):
 * `{ skip: … }` / `{ todo: … }` options (shorthand `{ skip }` included) and
 * `.skip(` / `.todo(` calls (`test.skip(…)`, `t.skip(…)`, `describe.todo(…)`).
 * Options passed straight to a non-runner call are not counted.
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
				call !== undefined && !isRunnerCall(call, runnerNames);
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
