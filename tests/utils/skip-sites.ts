/**
 * Counts skip sites in test files for the skip-count ratchet (#668):
 * `{ skip: … }` / `{ todo: … }` options (shorthand and quoted names included)
 * and `.skip(` / `.todo(` calls (`test.skip(…)`, `t.skip(…)`, `describe.todo(…)`).
 *
 * The count fails closed: every such option counts, wherever its object goes,
 * except an object passed straight to a function imported from production
 * code (`src/`, `default-plugins/`) or a Node built-in other than `node:test`.
 * Those never run tests, so their `skip` options (e.g. an output filter's) are
 * not skipped tests. Local helpers, aliases, reassigned or shadowed bindings,
 * test-runner imports and other packages are not trusted, since any of them
 * may run a test or hand the options on to one.
 * Comments, strings, template text and regex literals are not counted. The
 * committed allow-list is `tests/unit/skip-sites.json`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript-compiler-api";

export const SKIP_SCAN_ROOTS = ["tests"];

const TEST_RUNNER_MODULES = new Set(["node:test", "test"]);
const PRODUCTION_ROOTS = new Set(["src", "default-plugins"]);

/** Whether an import specifier names code that cannot run tests. */
function isNonRunnerModule(specifier: string): boolean {
	if (TEST_RUNNER_MODULES.has(specifier)) return false;
	if (specifier.startsWith("node:")) return true;
	if (!specifier.startsWith(".")) return false;
	const first = specifier
		.split(/[\\/]/)
		.find((segment) => segment !== ".." && segment !== ".");
	return first !== undefined && PRODUCTION_ROOTS.has(first);
}

/** Local names bound by imports from modules that cannot run tests. */
function nonRunnerImports(source: ts.SourceFile): Set<string> {
	const names = new Set<string>();
	for (const statement of source.statements) {
		if (
			!ts.isImportDeclaration(statement) ||
			!ts.isStringLiteral(statement.moduleSpecifier) ||
			!statement.importClause ||
			!isNonRunnerModule(statement.moduleSpecifier.text)
		) {
			continue;
		}
		const clause = statement.importClause;
		if (clause.name) names.add(clause.name.text);
		const bindings = clause.namedBindings;
		if (bindings && ts.isNamespaceImport(bindings)) {
			names.add(bindings.name.text);
		} else if (bindings) {
			for (const element of bindings.elements) names.add(element.name.text);
		}
	}
	return names;
}

/** Bindings assigned anywhere in the file, which may no longer hold their import. */
function reassignedNames(source: ts.SourceFile): Set<string> {
	const names = new Set<string>();
	const visit = (node: ts.Node): void => {
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
			node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
			ts.isIdentifier(node.left)
		) {
			names.add(node.left.text);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return names;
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

/** The identifier a callee is read from: `fn`, `ns.fn`, `ns["fn"]`. */
function calleeRoot(expression: ts.Expression): ts.Identifier | undefined {
	const callee = unwrappedExpression(expression);
	if (ts.isIdentifier(callee)) return callee;
	if (
		ts.isPropertyAccessExpression(callee) ||
		ts.isElementAccessExpression(callee)
	) {
		return calleeRoot(callee.expression);
	}
	return undefined;
}

/** Whether a local declaration in scope of `node` shadows the import `name`. */
function isShadowed(node: ts.Node, name: string): boolean {
	let found = false;
	const visitScope = (scope: ts.Node): void => {
		const check = (child: ts.Node): void => {
			if (found) return;
			if (
				(ts.isVariableDeclaration(child) ||
					ts.isParameter(child) ||
					ts.isFunctionDeclaration(child) ||
					ts.isClassDeclaration(child) ||
					ts.isBindingElement(child)) &&
				child.name &&
				ts.isIdentifier(child.name) &&
				child.name.text === name
			) {
				found = true;
				return;
			}
			ts.forEachChild(child, check);
		};
		ts.forEachChild(scope, check);
	};
	for (let scope = node.parent; scope; scope = scope.parent) {
		if (ts.isSourceFile(scope)) break;
		if (ts.isFunctionLike(scope) || ts.isBlock(scope)) visitScope(scope);
		if (found) return true;
	}
	return false;
}

/**
 * Whether `node` is passed straight to a function imported from code that
 * cannot run tests, so its options are not a test's options.
 */
function isNonRunnerArgument(
	node: ts.ObjectLiteralExpression,
	trusted: ReadonlySet<string>,
): boolean {
	let current: ts.Node = node;
	while (
		current.parent &&
		ts.isExpression(current.parent) &&
		unwrappedExpression(current.parent) !== current.parent
	) {
		current = current.parent;
	}
	const call = current.parent;
	if (
		!call ||
		!ts.isCallExpression(call) ||
		!call.arguments.some((argument) => argument === current)
	) {
		return false;
	}
	const root = calleeRoot(call.expression);
	return (
		root !== undefined && trusted.has(root.text) && !isShadowed(call, root.text)
	);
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
	const reassigned = reassignedNames(sourceFile);
	const trusted = new Set(
		[...nonRunnerImports(sourceFile)].filter((name) => !reassigned.has(name)),
	);
	let n = 0;
	const visit = (node: ts.Node): void => {
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			(node.expression.name.text === "skip" ||
				node.expression.name.text === "todo")
		) {
			n++;
		} else if (
			ts.isObjectLiteralExpression(node) &&
			!isNonRunnerArgument(node, trusted)
		) {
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
