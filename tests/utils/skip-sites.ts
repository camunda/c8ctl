/**
 * Counts skip sites in test files for the skip-count ratchet:
 * `{ skip: … }` / `{ todo: … }` options (shorthand and quoted names included)
 * and `.skip` / `.todo` member reads (`test.skip(…)`, `t["skip"](…)`,
 * `(describe.todo)(…)`, `test.skip.call(…)`, `const s = test.skip`,
 * `const { skip } = test`), plus named imports and re-exports of `skip` /
 * `todo` (`import { skip } from "node:test"`).
 *
 * The count fails closed: every such option counts, wherever its object goes,
 * except an object passed straight to a production helper listed in
 * `NON_RUNNER_HELPERS`. Each listed helper consumes its `skip` option itself
 * (e.g. as a line filter) and never returns or forwards it, so the option
 * cannot reach a test runner. Any other function is not trusted, since it may
 * run a test or hand its argument on to one (a production function that
 * returns or merges its input, `Object.assign`, `util._extend`, local helpers,
 * aliases, reassigned or shadowed bindings, runner imports, other packages).
 * Comments, strings, template text and regex literals are not counted. The
 * committed allow-list is `tests/unit/skip-sites.json`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import ts from "typescript-compiler-api";

export const SKIP_SCAN_ROOTS = ["tests"];

/**
 * Production helpers whose `skip` option is not a test's, keyed by module
 * path (relative to the repository root). Add a helper only when it consumes
 * the option and never returns or forwards it.
 */
const NON_RUNNER_HELPERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	// Takes `skip` as a predicate for lines it drops; returns `{ push, flush }`.
	["default-plugins/setup/helpers.ts", new Set(["createLineForwarder"])],
]);

/**
 * The helpers listed for the module an import names, resolved against the
 * importing file (repository-relative, `/`-separated).
 */
function listedModule(
	specifier: string,
	file: string,
): ReadonlySet<string> | undefined {
	if (!specifier.startsWith(".")) return undefined;
	const path = posix.normalize(
		posix.join(posix.dirname(file), specifier.split("\\").join("/")),
	);
	return NON_RUNNER_HELPERS.get(path);
}

/** Local names bound by named imports of listed non-runner helpers. */
function nonRunnerImports(source: ts.SourceFile, file: string): Set<string> {
	const names = new Set<string>();
	for (const statement of source.statements) {
		if (
			!ts.isImportDeclaration(statement) ||
			!ts.isStringLiteral(statement.moduleSpecifier)
		) {
			continue;
		}
		const helpers = listedModule(statement.moduleSpecifier.text, file);
		const bindings = statement.importClause?.namedBindings;
		if (!helpers || !bindings || !ts.isNamedImports(bindings)) continue;
		for (const element of bindings.elements) {
			const imported = (element.propertyName ?? element.name).text;
			if (!element.isTypeOnly && helpers.has(imported)) {
				names.add(element.name.text);
			}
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

/** The identifier a callee names, if it is called directly: `fn(…)`. */
function calleeIdentifier(
	expression: ts.Expression,
): ts.Identifier | undefined {
	const callee = unwrappedExpression(expression);
	return ts.isIdentifier(callee) ? callee : undefined;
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
		if (
			ts.isFunctionLike(scope) ||
			ts.isBlock(scope) ||
			ts.isForStatement(scope) ||
			ts.isForOfStatement(scope) ||
			ts.isForInStatement(scope) ||
			ts.isCatchClause(scope)
		) {
			visitScope(scope);
		}
		if (found) return true;
	}
	return false;
}

/**
 * Whether `node` is passed straight to a listed non-runner helper, so its
 * options are not a test's options.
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
	const root = calleeIdentifier(call.expression);
	return (
		root !== undefined &&
		trusted.has(root.text) &&
		!isShadowed(call, root.text) &&
		!callResultFlowsToCall(call)
	);
}

/** Whether a helper's result escapes to another call or return. */
function callResultFlowsToCall(call: ts.CallExpression): boolean {
	let expression: ts.Expression = call;
	let parent = call.parent;
	while (
		parent &&
		ts.isExpression(parent) &&
		unwrappedExpression(parent) !== parent
	) {
		expression = parent;
		parent = parent.parent;
	}
	if (
		parent &&
		ts.isCallExpression(parent) &&
		parent.arguments.includes(expression)
	) {
		return true;
	}
	if (
		parent &&
		ts.isExpressionStatement(parent) &&
		parent.expression === expression
	) {
		return false;
	}

	if (
		!parent ||
		!ts.isVariableDeclaration(parent) ||
		!ts.isIdentifier(parent.name)
	) {
		return true;
	}

	const names = new Set([parent.name.text]);
	const source = call.getSourceFile();
	let changed = true;
	while (changed) {
		changed = false;
		const visitAliases = (node: ts.Node): void => {
			if (
				ts.isVariableDeclaration(node) &&
				ts.isIdentifier(node.name) &&
				node.initializer
			) {
				const initializer = unwrappedExpression(node.initializer);
				if (
					ts.isIdentifier(initializer) &&
					names.has(initializer.text) &&
					!names.has(node.name.text)
				) {
					names.add(node.name.text);
					changed = true;
				}
			}
			if (
				ts.isBinaryExpression(node) &&
				node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
				node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
				ts.isIdentifier(node.left)
			) {
				const right = unwrappedExpression(node.right);
				if (
					ts.isIdentifier(right) &&
					names.has(right.text) &&
					!names.has(node.left.text)
				) {
					names.add(node.left.text);
					changed = true;
				}
			}
			ts.forEachChild(node, visitAliases);
		};
		visitAliases(source);
	}

	const containsAlias = (node: ts.Node): boolean => {
		if (ts.isFunctionLike(node)) return false;
		if (ts.isIdentifier(node) && names.has(node.text)) return true;
		let found = false;
		const visit = (child: ts.Node): void => {
			if (!found && containsAlias(child)) found = true;
		};
		ts.forEachChild(node, visit);
		return found;
	};
	let flows = false;
	const visitCalls = (node: ts.Node): void => {
		if (flows) return;
		if (ts.isCallExpression(node)) {
			flows = node.arguments.some(containsAlias);
		} else if (
			ts.isReturnStatement(node) &&
			node.expression &&
			containsAlias(node.expression)
		) {
			flows = true;
		}
		ts.forEachChild(node, visitCalls);
	};
	visitCalls(source);
	return flows;
}

function optionPropertyName(name: ts.PropertyName): string | undefined {
	if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
	if (ts.isComputedPropertyName(name)) return literalText(name.expression);
	return undefined;
}

/**
 * The text of a string literal, ignoring parentheses and type wrappers. An
 * identifier resolves to `skip`/`todo` when any `const` of that name in the
 * file holds that string (fail closed: scope is not checked, so a same-named
 * constant elsewhere still counts).
 */
function literalText(expression: ts.Expression): string | undefined {
	const inner = unwrappedExpression(expression);
	if (ts.isStringLiteralLike(inner)) return inner.text;
	if (ts.isIdentifier(inner)) return constantText(inner);
	return undefined;
}

function constantText(identifier: ts.Identifier): string | undefined {
	let result: string | undefined;
	const visit = (node: ts.Node): void => {
		if (result) return;
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.name.text === identifier.text &&
			node.initializer &&
			ts.isVariableDeclarationList(node.parent) &&
			(node.parent.flags & ts.NodeFlags.Const) !== 0
		) {
			const value = unwrappedExpression(node.initializer);
			if (
				ts.isStringLiteralLike(value) &&
				(value.text === "skip" || value.text === "todo")
			) {
				result = value.text;
				return;
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(identifier.getSourceFile());
	return result;
}

/**
 * Whether a member read is the value of a counted `skip`/`todo` option
 * (`{ skip: scenario.skip }`), so the site is not counted twice.
 */
function isOptionValue(
	node: ts.Expression,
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
	const property = current.parent;
	if (
		!property ||
		!ts.isPropertyAssignment(property) ||
		property.initializer !== current
	) {
		return false;
	}
	const name = optionPropertyName(property.name);
	return (
		(name === "skip" || name === "todo") &&
		!isNonRunnerArgument(property.parent, trusted)
	);
}

/**
 * A value binding brought in from another module: a named import, or a named
 * re-export (`export { x } from "…"`). Type-only ones bind no runtime value.
 */
function isValueImportOrReExport(
	node: ts.Node,
): node is ts.ImportSpecifier | ts.ExportSpecifier {
	if (ts.isImportSpecifier(node)) {
		return !node.isTypeOnly && !node.parent.parent.isTypeOnly;
	}
	if (ts.isExportSpecifier(node)) {
		const declaration = node.parent.parent;
		return (
			!node.isTypeOnly &&
			!declaration.isTypeOnly &&
			declaration.moduleSpecifier !== undefined
		);
	}
	return false;
}

/**
 * Skip sites in one test file. `file` is its repository-relative path, used to
 * resolve imports of listed helpers.
 */
export function countSkipSites(
	source: string,
	file = "tests/unit/skip-sites.test.ts",
): number {
	const sourceFile = ts.createSourceFile(
		"skip-sites.test.ts",
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	const reassigned = reassignedNames(sourceFile);
	const trusted = new Set(
		[...nonRunnerImports(sourceFile, file)].filter(
			(name) => !reassigned.has(name),
		),
	);
	let n = 0;
	const visit = (node: ts.Node): void => {
		// Every read of a `skip`/`todo` member counts, not only direct calls,
		// so wrapped callees, `.call`/`.apply`, aliases and destructuring are
		// counted too.
		if (
			ts.isPropertyAccessExpression(node) ||
			ts.isElementAccessExpression(node)
		) {
			const name = ts.isPropertyAccessExpression(node)
				? node.name.text
				: literalText(node.argumentExpression);
			if ((name === "skip" || name === "todo") && !isOptionValue(node, trusted))
				n++;
		} else if (
			ts.isBindingElement(node) &&
			ts.isObjectBindingPattern(node.parent)
		) {
			const key = node.propertyName ?? node.name;
			const name = ts.isIdentifier(key)
				? key.text
				: ts.isPropertyName(key)
					? optionPropertyName(key)
					: undefined;
			if (name === "skip" || name === "todo") n++;
		} else if (isValueImportOrReExport(node)) {
			// `node:test` exports `skip` and `todo` as bare functions too.
			const name = (node.propertyName ?? node.name).text;
			if (name === "skip" || name === "todo") n++;
		} else if (
			ts.isObjectLiteralExpression(node) &&
			!isNonRunnerArgument(node, trusted)
		) {
			for (const member of node.properties) {
				if (
					(ts.isPropertyAssignment(member) ||
						ts.isShorthandPropertyAssignment(member) ||
						ts.isGetAccessorDeclaration(member) ||
						ts.isMethodDeclaration(member)) &&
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
			const file = relative(root, abs).split(/[\\/]/).join("/");
			const n = countSkipSites(readFileSync(abs, "utf8"), file);
			if (n > 0) counts[file] = n;
		}
	}
	return counts;
}
