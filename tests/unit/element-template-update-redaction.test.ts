/**
 * MIG-011: reports and diagnostics redact sensitive values
 * (default-plugins/element-template/commands/migrate.ts)
 */

import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";
import { input, seedTemplateCache } from "../utils/element-template.ts";

const TASK = "Activity_17s7axj";
const PRIVATE = "PRIVATE-UNCHANGED-4839";
const secrets = [
	PRIVATE,
	"PRIVATE-DROP-4839",
	"PRIVATE-ADD-4839",
	"PRIVATE-MAPPED-4839",
	"PRIVATE-SOURCE-MAPPED-4839",
	"PRIVATE-CHANGED-4839",
	"PRIVATE-ADDED-4839",
	"PRIVATE-RESET-OLD-4839",
];
const dir = mkdtempSync(join(tmpdir(), "c8ctl-redaction-cli-"));
const bpmn = join(dir, "input.bpmn");
const targetPath = join(dir, "target.json");
const recipePath = join(dir, "recipe.json");
const env = { C8CTL_DATA_DIR: dir, C8CTL_OUTPUT_MODE: "text" };
const source = {
	id: "redaction.source",
	name: "Source",
	version: 1,
	appliesTo: ["bpmn:Task"],
	groups: [{ id: "auth", label: "Credentials" }],
	properties: [
		input("unchanged", PRIVATE, { id: "apiKey" }),
		input("removed", secrets[1], { label: "Password" }),
		input("mapped", secrets[4], { group: "auth" }),
		input("changed", secrets[5], { group: "credentials" }),
		input("reset", secrets[7], { id: "password" }),
		input("maxTokens", "2000", { label: "Maximum tokens" }),
	],
};
const recipe = {
	schemaVersion: 1,
	sources: [
		{
			kind: "change",
			sourceTemplateId: source.id,
			paths: [
				{
					from: "mapped",
					to: "destination",
					valueMap: { rules: [{ match: "*", value: secrets[3] }] },
				},
				{
					to: "changed",
					set: secrets[2],
					note: `unchanged credential ${PRIVATE}`,
				},
			],
		},
	],
};
const target = {
	id: "redaction.target",
	name: "Target",
	version: 1,
	appliesTo: ["bpmn:Task"],
	metadata: { migratesFrom: recipe },
	properties: [
		input("unchanged", "", { id: "apiKey" }),
		input("destination", ""),
		input("changed", "", { group: "credentials" }),
		input("added", secrets[6], { id: "accessToken" }),
		input("reset", "", { id: "password", feel: "required" }),
		input("maxTokens", "2000", { label: "Maximum tokens" }),
	],
};

function assertPrivateAbsent(output: string) {
	for (const secret of secrets) assert.ok(!output.includes(secret), output);
}

before(async () => {
	// The explicit target's metadata must win over the same cached identity.
	seedTemplateCache(dir, [
		source,
		{
			...target,
			properties: target.properties.map((p) => input(p.binding.name, "")),
		},
	]);
	const sourcePath = join(dir, "source.json");
	writeFileSync(sourcePath, JSON.stringify(source));
	const seeded = await c8WithEnv(
		env,
		"element-template",
		"apply",
		sourcePath,
		TASK,
		"tests/fixtures/simple.bpmn",
	);
	assert.equal(seeded.status, 0, seeded.stderr);
	writeFileSync(bpmn, seeded.stdout);
	writeFileSync(targetPath, JSON.stringify(target));
});
after(() => rmSync(dir, { recursive: true, force: true }));

for (const flags of [
	["--dry-run"],
	["--dry-run", "--json"],
	["--dry-run", "--allow-lossy"],
	[],
	["--in-place", "--allow-lossy", "--json"],
]) {
	test(`redacts metadata-driven diffs and known credentials in notes: ${flags.join(" ") || "XML"}`, async () => {
		const original = readFileSync(bpmn, "utf8");
		const file = join(dir, `case-${flags.join("-") || "xml"}.bpmn`);
		writeFileSync(file, original);
		const result = await c8WithEnv(
			env,
			"element-template",
			"update",
			source.id,
			TASK,
			file,
			"--to",
			targetPath,
			...flags,
		);
		// A lossy dry run predicts the blocked write without --allow-lossy.
		const blocked =
			flags.includes("--dry-run") && !flags.includes("--allow-lossy");
		assert.equal(result.status, blocked ? 1 : 0, result.stderr);
		const xmlOutput = flags.length === 0;
		assertPrivateAbsent(result.stderr);
		if (!xmlOutput) assertPrivateAbsent(result.stdout);
		const reporting = xmlOutput ? result.stderr : result.stdout;
		assert.match(reporting, /\[REDACTED\]/);
		assert.match(reporting, /unchanged credential/);
		if (flags.includes("--json")) {
			const diff = JSON.parse(reporting).results[0].report;
			for (const collection of ["dropped", "added", "changed", "moved"])
				assert.ok(diff[collection].length > 0, reporting);
		} else {
			for (const marker of ["-", "+", "~"])
				assert.match(reporting, new RegExp(`^ {2}\\${marker} `, "m"));
		}
		assert.equal(readFileSync(bpmn, "utf8"), original);
		if (flags.includes("--dry-run"))
			assert.equal(readFileSync(file, "utf8"), original);
		else {
			// XML is the model artifact, intentionally containing real credentials.
			const xml = xmlOutput ? result.stdout : readFileSync(file, "utf8");
			for (const secret of [
				PRIVATE,
				secrets[2],
				secrets[3],
				secrets[6],
				secrets[7],
			])
				assert.ok(xml.includes(secret), xml);
		}
	});
}

for (const json of [false, true]) {
	test(`redacts update reports and no-ops in ${json ? "JSON" : "text"}`, async () => {
		const data = join(dir, `update-${json}`);
		const upgraded = {
			...source,
			version: 2,
			name: `Updated ${PRIVATE}`,
			metadata: {
				migratesFrom: {
					schemaVersion: 1,
					sources: [
						{
							kind: "upgrade",
							sourceTemplateId: source.id,
							toVersion: 2,
							paths: [{ to: "changed", set: secrets[2], note: PRIVATE }],
						},
					],
				},
			},
		};
		seedTemplateCache(data, [source, upgraded]);
		const file = join(data, "update.bpmn");
		writeFileSync(file, readFileSync(bpmn));
		for (const dryRun of [true, false, false]) {
			const original = readFileSync(file, "utf8");
			const result = await c8WithEnv(
				{ ...env, C8CTL_DATA_DIR: data },
				"element-template",
				"update",
				source.id,
				TASK,
				file,
				"--in-place",
				"--allow-lossy",
				...(dryRun ? ["--dry-run"] : []),
				...(json ? ["--json"] : []),
			);
			assert.equal(result.status, 0, result.stderr);
			assertPrivateAbsent(result.stdout);
			assertPrivateAbsent(result.stderr);
			assert.match(result.stdout, /\[REDACTED\]/);
			if (dryRun) assert.equal(readFileSync(file, "utf8"), original);
			else assert.ok(readFileSync(file, "utf8").includes(PRIVATE));
		}
	});
}

for (const json of [false, true]) {
	test(`redacts embedded recipe and target validation diagnostics in ${json ? "JSON" : "text"}`, async () => {
		for (const invalid of [
			{ ...target, metadata: { migratesFrom: { ...recipe, [PRIVATE]: true } } },
			// Only the target knows this value.
			{
				...target,
				metadata: { migratesFrom: { ...recipe, [secrets[6]]: true } },
			},
			{
				...target,
				properties: target.properties.map((p) =>
					p.binding.name === "destination"
						? { ...p, constraints: { pattern: `^${PRIVATE}$` } }
						: p,
				),
			},
		]) {
			const path = join(dir, "invalid-target.json");
			writeFileSync(path, JSON.stringify(invalid));
			const original = readFileSync(bpmn, "utf8");
			const result = await c8WithEnv(
				env,
				"element-template",
				"update",
				source.id,
				TASK,
				bpmn,
				"--to",
				path,
				"--in-place",
				"--verbose",
				...(json ? ["--json"] : []),
			);
			assert.equal(result.status, 1, result.stdout);
			assertPrivateAbsent(result.stdout);
			assertPrivateAbsent(result.stderr);
			assert.equal(readFileSync(bpmn, "utf8"), original);
		}
	});
}

for (const flags of [
	[],
	["--dry-run"],
	["--dry-run", "--json"],
	["--in-place", "--json"],
]) {
	test(`redacts no-op identity text without rewriting BPMN: ${flags.join(" ") || "XML"}`, async () => {
		const noopPath = join(dir, "noop.json");
		writeFileSync(
			noopPath,
			JSON.stringify({ ...source, name: `Source ${PRIVATE}` }),
		);
		const original = readFileSync(bpmn, "utf8");
		const result = await c8WithEnv(
			env,
			"element-template",
			"update",
			source.id,
			TASK,
			bpmn,
			"--to",
			noopPath,
			...flags,
		);
		assert.equal(result.status, 0, result.stderr);
		assertPrivateAbsent(result.stderr);
		if (flags.length === 0) assert.equal(result.stdout, original);
		else assertPrivateAbsent(result.stdout);
		assert.equal(readFileSync(bpmn, "utf8"), original);
		if (flags.includes("--json"))
			assert.equal(JSON.parse(result.stdout).results[0].noop, true);
	});
}

for (const json of [false, true]) {
	for (const malformed of [false, true]) {
		test(`redacts explicit recipe ${malformed ? "JSON syntax" : "validation"} errors in ${json ? "JSON" : "text"}`, async () => {
			writeFileSync(
				recipePath,
				malformed
					? `{"${PRIVATE}": invalid}`
					: JSON.stringify({ ...recipe, [PRIVATE]: true }),
			);
			const original = readFileSync(bpmn, "utf8");
			const result = await c8WithEnv(
				env,
				"element-template",
				"update",
				source.id,
				TASK,
				bpmn,
				"--to",
				targetPath,
				"--recipe",
				recipePath,
				"--in-place",
				"--verbose",
				...(json ? ["--json"] : []),
			);
			assert.equal(result.status, 1);
			assertPrivateAbsent(result.stdout);
			assertPrivateAbsent(result.stderr);
			assert.match(result.stderr, /recipe/i);
			assert.equal(readFileSync(bpmn, "utf8"), original);
		});
	}
}

test("redacts a secret-marked field of a source template the engine filters out", async () => {
	const data = join(dir, "incompatible-source");
	const marked = "PRIVATE-MARKED-4839";
	const legacy = {
		id: "redaction.legacy",
		name: "Legacy",
		version: 1,
		appliesTo: ["bpmn:Task"],
		engines: { camunda: "^99.0.0" },
		properties: [input("neutral", marked, { secret: true })],
	};
	const modern = {
		id: "redaction.modern",
		name: "Modern",
		version: 1,
		appliesTo: ["bpmn:Task"],
		properties: [input("other", "")],
	};
	seedTemplateCache(data, [legacy, modern]);
	const legacyPath = join(data, "legacy.json");
	const modernPath = join(data, "modern.json");
	const file = join(data, "legacy.bpmn");
	writeFileSync(legacyPath, JSON.stringify(legacy));
	writeFileSync(modernPath, JSON.stringify(modern));
	const seeded = await c8WithEnv(
		{ ...env, C8CTL_DATA_DIR: data },
		"element-template",
		"apply",
		legacyPath,
		TASK,
		"tests/fixtures/simple.bpmn",
	);
	assert.equal(seeded.status, 0, seeded.stderr);
	writeFileSync(file, seeded.stdout);
	for (const json of [false, true]) {
		const result = await c8WithEnv(
			{ ...env, C8CTL_DATA_DIR: data },
			"element-template",
			"update",
			legacy.id,
			TASK,
			file,
			"--to",
			modernPath,
			"--dry-run",
			"--allow-lossy",
			...(json ? ["--json"] : []),
		);
		assert.equal(result.status, 0, result.stderr);
		assert.ok(!result.stdout.includes(marked), result.stdout);
		assert.ok(!result.stderr.includes(marked), result.stderr);
		assert.match(result.stdout + result.stderr, /\[REDACTED\]/);
	}
});

test("redacts a credential marked only by a cache-loaded source version in a target recipe diagnostic", async () => {
	const data = join(dir, "mixed-source");
	const marked = "PRIVATE-CACHE-MARKED-4839";
	const SCHEMA =
		"https://unpkg.com/@camunda/zeebe-element-templates-json-schema/resources/schema.json";
	const base = {
		id: "redaction.mixed",
		name: "Mixed",
		appliesTo: ["bpmn:Task"],
		properties: [input("neutral", marked)],
	};
	const cachedV1 = {
		...base,
		version: 1,
		properties: [input("neutral", marked, { secret: true })],
	};
	const localV2 = { ...base, version: 2 };
	const cachedTarget = {
		id: base.id,
		name: "Target",
		version: 3,
		appliesTo: ["bpmn:Task"],
		metadata: {
			migratesFrom: {
				schemaVersion: 1,
				sources: [],
				[marked]: true,
			},
		},
		properties: [input("neutral", "")],
	};
	seedTemplateCache(data, [cachedV1, cachedTarget]);
	const localDir = join(data, ".camunda", "element-templates");
	mkdirSync(localDir, { recursive: true });
	writeFileSync(
		join(localDir, "local.json"),
		JSON.stringify([{ $schema: SCHEMA, ...localV2 }]),
	);
	const localPath = join(data, "local-v2.json");
	writeFileSync(localPath, JSON.stringify(localV2));
	const file = join(data, "mixed.bpmn");
	const seeded = await c8WithEnv(
		{ ...env, C8CTL_DATA_DIR: data },
		"element-template",
		"apply",
		localPath,
		TASK,
		"tests/fixtures/simple.bpmn",
	);
	assert.equal(seeded.status, 0, seeded.stderr);
	writeFileSync(file, seeded.stdout);
	for (const json of [false, true]) {
		const result = await c8WithEnv(
			{ ...env, C8CTL_DATA_DIR: data },
			"element-template",
			"update",
			base.id,
			TASK,
			file,
			"--to",
			`${base.id}@3`,
			"--dry-run",
			...(json ? ["--json"] : []),
		);
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.ok(!result.stdout.includes(marked), result.stdout);
		assert.ok(!result.stderr.includes(marked), result.stderr);
	}
});

test("refreshes cached source redaction before parsing an explicit recipe for a pinned local target", async () => {
	const data = join(dir, "pinned-local-target");
	const marked = "PRIVATE-PINNED-SOURCE-4839";
	const sourceId = "redaction.pinned";
	const cachedSource = {
		id: sourceId,
		name: "Pinned source",
		version: 1,
		appliesTo: ["bpmn:Task"],
		properties: [input("credential", marked, { secret: true })],
	};
	const localTarget = {
		...cachedSource,
		version: 2,
		properties: [input("credential", "")],
	};
	const appliedSource = {
		...cachedSource,
		properties: [input("credential", "USER-SECRET-NOT-CACHED-4839")],
	};
	seedTemplateCache(data, [cachedSource]);
	const localDir = join(data, ".camunda", "element-templates");
	mkdirSync(localDir, { recursive: true });
	writeFileSync(
		join(localDir, "local.json"),
		JSON.stringify([
			{
				$schema:
					"https://unpkg.com/@camunda/zeebe-element-templates-json-schema/resources/schema.json",
				...localTarget,
			},
		]),
	);
	const sourcePath = join(data, "source.json");
	writeFileSync(sourcePath, JSON.stringify(appliedSource));
	const seeded = await c8WithEnv(
		{ ...env, C8CTL_DATA_DIR: data },
		"element-template",
		"apply",
		sourcePath,
		TASK,
		"tests/fixtures/simple.bpmn",
	);
	assert.equal(seeded.status, 0, seeded.stderr);
	const file = join(data, "pinned.bpmn");
	writeFileSync(file, seeded.stdout);
	const recipePath = join(data, "duplicate-recipe.json");
	writeFileSync(
		recipePath,
		JSON.stringify({
			schemaVersion: 1,
			sources: [
				{ kind: "upgrade", sourceTemplateId: sourceId, toVersion: 1 },
				{ kind: "change", sourceTemplateId: marked, paths: [] },
				{ kind: "change", sourceTemplateId: marked, paths: [] },
			],
		}),
	);

	for (const json of [false, true]) {
		const result = await c8WithEnv(
			{ ...env, C8CTL_DATA_DIR: data },
			"element-template",
			"update",
			sourceId,
			TASK,
			file,
			"--to",
			`${sourceId}@2`,
			"--recipe",
			recipePath,
			"--dry-run",
			...(json ? ["--json"] : []),
		);
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stderr + result.stdout, /declared twice/);
		assert.ok(!result.stdout.includes(marked), result.stdout);
		assert.ok(!result.stderr.includes(marked), result.stderr);
	}
});

for (const json of [false, true]) {
	test(`redacts a cached source credential in a missing --to pin in ${json ? "JSON" : "text"}`, async () => {
		// The pin fails before the BPMN is imported, so only templates mark it.
		const result = await c8WithEnv(
			env,
			"element-template",
			"update",
			source.id,
			TASK,
			bpmn,
			"--to",
			`${secrets[4]}@7`,
			"--dry-run",
			...(json ? ["--json"] : []),
		);
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr + result.stdout, /REDACTED/);
		assertPrivateAbsent(result.stdout);
		assertPrivateAbsent(result.stderr);
	});

	test(`does not expose a BPMN secret override in a missing --to pin in ${json ? "JSON" : "text"}`, async () => {
		const actualSecret = "PRIVATE-BPMN-OVERRIDE-4839";
		const file = join(
			dir,
			`missing-pin-override-${json ? "json" : "text"}.bpmn`,
		);
		// The secret-marked apiKey override differs from its template default.
		const xml = readFileSync(bpmn, "utf8").replace(PRIVATE, actualSecret);
		assert.ok(xml.includes(actualSecret));
		writeFileSync(file, xml);
		const result = await c8WithEnv(
			env,
			"element-template",
			"update",
			source.id,
			TASK,
			file,
			"--to",
			`${actualSecret}@7`,
			"--dry-run",
			...(json ? ["--json"] : []),
		);
		assert.equal(result.status, 1, result.stdout);
		assert.ok(!result.stdout.includes(actualSecret), result.stdout);
		assert.ok(!result.stderr.includes(actualSecret), result.stderr);
	});

	test(`does not expose a BPMN secret override in a conflicting --to pin in ${json ? "JSON" : "text"}`, async () => {
		const actualSecret = "PRIVATE-BPMN-CONFLICT-4839";
		const data = join(dir, `conflicting-pin-${json ? "json" : "text"}`);
		const pinned = { ...target, id: actualSecret, metadata: undefined };
		seedTemplateCache(data, [
			source,
			pinned,
			{ ...pinned, name: "Conflicting" },
		]);
		const file = join(data, "input.bpmn");
		writeFileSync(
			file,
			readFileSync(bpmn, "utf8").replace(PRIVATE, actualSecret),
		);
		const result = await c8WithEnv(
			{ ...env, C8CTL_DATA_DIR: data },
			"element-template",
			"update",
			source.id,
			TASK,
			file,
			"--to",
			`${actualSecret}@1`,
			"--dry-run",
			...(json ? ["--json"] : []),
		);
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr + result.stdout, /Conflicting definitions/);
		assert.ok(!result.stdout.includes(actualSecret), result.stdout);
		assert.ok(!result.stderr.includes(actualSecret), result.stderr);
	});

	for (const [marker, pinned] of [
		["binding name", true],
		["cached source", true],
		["local source", true],
		["cached source", false],
	] as const) {
		test(`does not expose a BPMN credential marked by its ${marker} in a malformed local template's name ${pinned ? "before a --to pin" : "without --to"} in ${json ? "JSON" : "text"}`, async () => {
			const actualSecret = "PRIVATE-BPMN-FILENAME-4839";
			const data = join(
				dir,
				`malformed-local-${marker.replace(" ", "-")}-${pinned}-${json ? "json" : "text"}`,
			);
			const localDir = join(data, ".camunda", "element-templates");
			mkdirSync(localDir, { recursive: true });
			writeFileSync(join(localDir, `${actualSecret}.json`), "{ not json");
			const file = join(data, "input.bpmn");
			// "connKey2" is not a credential by name; only a template can mark it.
			const binding = marker === "binding name" ? "apiKey" : "connKey2";
			const xml = readFileSync(bpmn, "utf8")
				.replace('target="unchanged"', `target="${binding}"`)
				.replace(PRIVATE, actualSecret);
			assert.ok(xml.includes(`target="${binding}"`));
			writeFileSync(file, xml);
			const marked = {
				...source,
				properties: [input("connKey2", "", { secret: true })],
			};
			if (marker === "local source") {
				writeFileSync(join(localDir, "source.json"), JSON.stringify(marked));
			}
			seedTemplateCache(data, [
				marker === "cached source" ? marked : source,
				target,
			]);
			const result = await c8WithEnv(
				{ ...env, C8CTL_DATA_DIR: data },
				"element-template",
				"update",
				source.id,
				TASK,
				file,
				...(pinned ? ["--to", `${target.id}@1`] : []),
				"--dry-run",
				...(json ? ["--json"] : []),
			);
			assert.equal(result.status, 1, result.stdout);
			assert.match(result.stderr + result.stdout, /parse error/);
			assert.ok(!result.stdout.includes(actualSecret), result.stdout);
			assert.ok(!result.stderr.includes(actualSecret), result.stderr);
		});
	}

	test(`redacts a local source credential in a missing --to pin in ${json ? "JSON" : "text"}`, async () => {
		const data = join(dir, `missing-pin-local-${json ? "json" : "text"}`);
		const localDir = join(data, ".camunda", "element-templates");
		mkdirSync(localDir, { recursive: true });
		writeFileSync(
			join(localDir, "source.json"),
			JSON.stringify({
				$schema:
					"https://unpkg.com/@camunda/zeebe-element-templates-json-schema/resources/schema.json",
				...source,
			}),
		);
		const file = join(data, "input.bpmn");
		writeFileSync(file, readFileSync(bpmn, "utf8"));
		// Only the local file marks the credential; the cache lacks the source.
		const cacheDir = join(data, "cache");
		seedTemplateCache(cacheDir, [{ ...target, id: "redaction.other" }]);
		const result = await c8WithEnv(
			{ ...env, C8CTL_DATA_DIR: cacheDir },
			"element-template",
			"update",
			source.id,
			TASK,
			file,
			"--to",
			`${secrets[4]}@7`,
			"--dry-run",
			...(json ? ["--json"] : []),
		);
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr + result.stdout, /REDACTED/);
		assertPrivateAbsent(result.stdout);
		assertPrivateAbsent(result.stderr);
	});

	test(`redacts a source credential in a rejected --to URL in ${json ? "JSON" : "text"}`, async () => {
		// Only the source template's Credentials group marks this value.
		const result = await c8WithEnv(
			env,
			"element-template",
			"update",
			source.id,
			TASK,
			bpmn,
			"--to",
			`http://example.invalid/${secrets[4]}.json`,
			"--dry-run",
			...(json ? ["--json"] : []),
		);
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr + result.stdout, /Insecure template URL/);
		assertPrivateAbsent(result.stdout);
		assertPrivateAbsent(result.stderr);
	});
}
