/**
 * Biome gives editor-time feedback when command code imports an SDK package.
 * The AST guard in sdk-boundary.test.ts stays the source of
 * truth for operation calls; this test only checks the Biome import rule.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const biomeBin = createRequire(import.meta.url).resolve(
	"@biomejs/biome/bin/biome",
);

// Lint in a scratch copy of the repo's Biome config, so no stray file
// lands in src/ where other tests scan it.
function lint(path: string, source: string) {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-biome-"));
	try {
		cpSync(join(root, "biome.json"), join(dir, "biome.json"));
		cpSync(join(root, "plugins"), join(dir, "plugins"), { recursive: true });
		const file = join(dir, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, source);
		const r = spawnSync(process.execPath, [biomeBin, "lint", path], {
			cwd: dir,
			encoding: "utf8",
		});
		return { status: r.status, output: r.stdout + r.stderr };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("biome noRestrictedImports for SDK packages in src/commands", () => {
	for (const specifier of [
		"@camunda8/orchestration-cluster-api",
		"@camunda8/orchestration-cluster-api/operations",
		"@camunda8/hub-api",
		"@camunda8/hub-api/operations",
		"@camunda8/console-api",
		"@camunda8/console-api/operations",
	]) {
		test(`flags an import of ${specifier} in a command`, () => {
			const r = lint(
				"src/commands/new-command.ts",
				`import { x } from "${specifier}";\nexport const y = x;\n`,
			);
			assert.notStrictEqual(r.status, 0, r.output);
			assert.match(r.output, /noRestrictedImports/);
		});
	}

	test("allows the same import in the services layer", () => {
		const r = lint(
			"src/services/new-service.ts",
			'import { x } from "@camunda8/orchestration-cluster-api";\nexport const y = x;\n',
		);
		assert.doesNotMatch(r.output, /noRestrictedImports/);
	});
});
