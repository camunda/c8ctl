/**
 * Architectural guard: redaction lives in one module, `src/core/redact.ts`
 * (https://github.com/camunda/c8ctl/issues/1493).
 *
 * Per-site redactors hardened one case at a time never converged: every
 * review round found another edge class. So every URL, free-text and error
 * redaction goes through the module's three rules, and a new
 * `function …redact…` (or a `const …redact… = (…) =>`, or a method named
 * `…redact…`) anywhere else in `src/` or `default-plugins/` fails this test.
 * A new case becomes a row in the shared corpus
 * (`tests/unit/redact-corpus.test.ts`), not a new code path.
 *
 * An exception is a `file + reason` entry in `ALLOWED`. An entry that no
 * longer matches a definition fails too, so the list only shrinks.
 */

import assert from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, test } from "node:test";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const MODULE = "src/core/redact.ts";
const ROOTS = ["src", "default-plugins"];

/** Files that may define a redactor, and why. */
const ALLOWED: Readonly<Record<string, string>> = {
	"default-plugins/element-template/migration-output.ts":
		"masks the element-template field values a migration marks sensitive " +
		"(domain values named by the template), not URLs, credentials in text " +
		"or errors",
};

/** A definition whose name contains `redact` (any case). */
const DEFINITION =
	/\bfunction\s*\*?\s*(\w*redact\w*)\s*[<(]|\b(?:const|let|var)\s+(\w*redact\w*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|\w+\s*=>)|^\s*(?:(?:public|private|protected|static|async|readonly)\s+)*(\w*redact\w*)\s*\([^)]*\)\s*(?::[^{]+)?\{/gim;

function sourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			out.push(...sourceFiles(path));
		} else if (/\.(ts|js|mjs|cjs)$/.test(entry.name)) {
			out.push(path);
		}
	}
	return out;
}

/** `file → names` of every redactor defined outside the module. */
function findRedactors(files: readonly string[]): Map<string, string[]> {
	const found = new Map<string, string[]>();
	for (const file of files) {
		const rel = relative(PROJECT_ROOT, file).split("\\").join("/");
		if (rel === MODULE) continue;
		const text = readFileSync(file, "utf8");
		const names = [...text.matchAll(DEFINITION)].map(
			(m) => m[1] ?? m[2] ?? m[3],
		);
		if (names.length > 0) found.set(rel, names);
	}
	return found;
}

describe("redaction lives in src/core/redact.ts (#1493)", () => {
	const files = ROOTS.flatMap((root) => sourceFiles(join(PROJECT_ROOT, root)));
	const found = findRedactors(files);

	test("no redactor is defined outside the module", () => {
		const offenders = [...found]
			.filter(([file]) => !(file in ALLOWED))
			.map(([file, names]) => `${file}: ${names.join(", ")}`);
		assert.deepStrictEqual(
			offenders,
			[],
			"Use src/core/redact.ts (redactUrl, redactRequestUrl, redactText, " +
				"redactJson, redactProblem, redactError) and add a corpus row in " +
				"tests/unit/redact-corpus.test.ts instead of a new redactor.",
		);
	});

	test("every allow-list entry still matches a definition", () => {
		for (const file of Object.keys(ALLOWED)) {
			assert.ok(found.has(file), `stale ALLOWED entry: ${file}`);
		}
	});

	test("the scan finds each definition form", () => {
		const forms = [
			"function redactThing(x) {}",
			"export async function redactThing<T>(x: T) {}",
			"const redactThing = (x: string): string => x;",
			"const redactThing = async (x) => x;",
			"let redactThing = function (x) {};",
			"const redactThing = x => x;",
			"\tprivate redactThing(text: string): string {",
		];
		for (const form of forms) {
			assert.ok(
				[...form.matchAll(DEFINITION)].length === 1,
				`not detected: ${form}`,
			);
		}
		for (const call of [
			"const x = redactText(y);",
			"return redactError(error);",
			"import { redactText } from './core/index.ts';",
		]) {
			assert.strictEqual(
				[...call.matchAll(DEFINITION)].length,
				0,
				`false positive: ${call}`,
			);
		}
	});
});
