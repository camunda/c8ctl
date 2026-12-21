/**
 * UPD-PIN: `update --to <id>@<n>` with missing, valid, shadowed and
 * cold-cache pins (default-plugins/element-template/commands/migrate.ts).
 * Why a missing pin still loads the vendor bundle: docs/design.md,
 * "Unavailable `--to` pins".
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { c8WithOptions } from "../utils/cli.ts";
import { input } from "../utils/element-template.ts";
import {
	createUpdateWorkspace,
	updateFixtures,
	versionOf,
} from "../utils/update-workspace.ts";

const { TASK, V1, V2 } = updateFixtures;
const SCHEMA =
	"https://unpkg.com/@camunda/zeebe-element-templates-json-schema/resources/schema.json";
const local = (template: object) => ({ $schema: SCHEMA, ...template });
/** Same id and version as V2, but a different destination binding. */
const CACHED_V2 = {
	...V2,
	metadata: undefined,
	properties: [...V2.properties.slice(0, 2), input("cachedUrl", "")],
};

const workspace = createUpdateWorkspace();
const { ws } = workspace;

/** A project with the applied-V1 diagram and, optionally, local templates. */
function project(templates: object[] = []): string {
	const root = mkdtempSync(join(ws.workDir, "pin-"));
	const bpmn = join(root, "v1.bpmn");
	writeFileSync(bpmn, readFileSync(ws.versionedBpmn, "utf-8"));
	if (templates.length > 0) {
		const dir = join(root, ".camunda", "element-templates");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "custom.json"),
			JSON.stringify(templates.map(local)),
		);
	}
	return bpmn;
}

function run(dataDir: string, bpmn: string, pin: string) {
	return c8WithOptions(
		{
			env: {
				C8CTL_DATA_DIR: dataDir,
				C8CTL_MODELER_DIR: mkdtempSync(join(ws.workDir, "modeler-")),
				C8CTL_OUTPUT_MODE: "text",
			},
		},
		"element-template",
		"update",
		V1.id,
		TASK,
		bpmn,
		"--to",
		`${V1.id}@${pin}`,
	);
}

const cold = () => mkdtempSync(join(ws.workDir, "cold-"));

describe("element-template update --to <id>@<n>", () => {
	before(() => workspace.setup());
	after(() => workspace.teardown());

	test("missing pin in the cache names the version and the available ones", async () => {
		const result = await run(
			workspace.dataDirWithCache([V1, V2]),
			project(),
			"9",
		);
		assert.equal(result.status, 1);
		assert.match(
			result.stderr,
			/Element template 'io\.example\.versioned' has no version 9\. Available: 1, 2\./,
		);
		assert.equal(result.stdout, "");
	});

	test("missing local pin falls back to the cache for its diagnostic", async () => {
		const result = await run(
			workspace.dataDirWithCache([V1, V2]),
			project([V1, V2]),
			"9",
		);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /has no version 9\. Available: 1, 2\./);
	});

	test("missing local pin with a cold cache asks for a sync", async () => {
		const result = await run(cold(), project([V1, V2]), "9");
		assert.equal(result.status, 1);
		assert.match(result.stderr, /Element template cache not found/);
	});

	test("valid pin from the cache updates the element", async () => {
		const result = await run(
			workspace.dataDirWithCache([V1, V2]),
			project(),
			"2",
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(versionOf(result.stdout, TASK), "2");
		assert.match(result.stdout, /source="https:\/\/v1" target="url"/);
	});

	test("valid local pin works with a cold cache", async () => {
		const result = await run(cold(), project([V1, V2]), "2");
		assert.equal(result.status, 0, result.stderr);
		assert.equal(versionOf(result.stdout, TASK), "2");
	});

	test("a local pin shadows the cached template with the same version", async () => {
		const result = await run(
			workspace.dataDirWithCache([V1, CACHED_V2]),
			project([V1, V2]),
			"2",
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(versionOf(result.stdout, TASK), "2");
		assert.match(result.stdout, /target="url"/);
		assert.doesNotMatch(result.stdout, /cachedUrl/);
	});
});
