/**
 * `element-template update` with template `updatePaths`
 * (default-plugins/element-template/commands/migrate.ts)
 */

import assert from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { input } from "../utils/element-template.ts";
import {
	createUpdateWorkspace,
	NEW,
	OLD,
	TASK,
	taskXml,
	V1,
} from "../utils/update-workspace.ts";

const w = createUpdateWorkspace();
const { ws, run, dataDirWithCache, setup, teardown } = w;
before(setup);
after(teardown);

const zeebeInput = (name: string) => ({ type: "zeebe:input", name });

/** A newer template that replaces OLD, declaring the move as updatePaths. */
const FOUNDRY = {
	...NEW,
	id: "io.example.foundry",
	name: "Foundry connector",
	metadata: undefined,
	updatePaths: [
		{
			templateId: OLD.id,
			hints: [
				{
					from: zeebeInput("provider"),
					to: zeebeInput("backend.type"),
					values: { azure: "foundry", "*": "other" },
				},
				{ from: zeebeInput("endpoint"), to: zeebeInput("backend.endpoint") },
				{ from: zeebeInput("maxTokens"), to: zeebeInput("model.maxTokens") },
			],
		},
	],
	properties: [
		{
			type: "Hidden",
			value: "io.example.foundry",
			binding: { type: "zeebe:taskDefinition", property: "type" },
		},
		input("backend.type", "", { label: "Backend", group: "model" }),
		input("backend.endpoint", "", { label: "API endpoint", group: "model" }),
		input("model.maxTokens", "", { label: "Maximum tokens", group: "model" }),
	],
};

/** Same move, but the target has no field for maxTokens: an itemized loss. */
const LOSSY = {
	...FOUNDRY,
	id: "io.example.lossy",
	properties: FOUNDRY.properties.filter(
		(p) =>
			!("binding" in p) ||
			!("name" in p.binding) ||
			p.binding.name !== "model.maxTokens",
	),
};

/** updatePaths and an embedded recipe; updatePaths win, never merged. */
const BOTH = {
	...FOUNDRY,
	id: "io.example.both",
	metadata: {
		migratesFrom: {
			schemaVersion: 1,
			sources: [
				{
					kind: "change",
					sourceTemplateId: OLD.id,
					paths: [
						{ from: "endpoint", to: "backend.endpoint" },
						{ to: "backend.type", set: "from-recipe" },
					],
				},
			],
		},
	},
};

/** A version bump of V1 declared as updatePaths. */
const V2_PATHS = {
	...V1,
	version: 2,
	updatePaths: [
		{
			beforeVersion: 2,
			hints: [{ from: zeebeInput("endpoint"), to: zeebeInput("url") }],
		},
	],
	properties: [
		V1.properties[0],
		input("provider", "azure", { label: "Provider", group: "model" }),
		input("url", "", { label: "URL", group: "model" }),
	],
};

function templateFile(template: object, name: string): string {
	const path = join(ws.workDir, `${name}.json`);
	writeFileSync(path, JSON.stringify(template));
	return path;
}

function copyOf(file: string, name: string) {
	const copy = join(ws.workDir, name);
	const content = readFileSync(file, "utf-8");
	writeFileSync(copy, content);
	return { copy, content };
}

test("moves and transforms values to another template in one updatePaths operation", async () => {
	const { copy } = copyOf(ws.oldBpmn, "journey.bpmn");
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(FOUNDRY, "foundry"),
		"--in-place",
	);
	assert.strictEqual(result.status, 0, result.stderr);
	const task = taskXml(readFileSync(copy, "utf-8"), TASK);
	assert.match(task, /modelerTemplate="io.example.foundry"/);
	assert.match(task, /source="foundry" target="backend.type"/);
	assert.match(task, /source="https:\/\/x" target="backend.endpoint"/);
	assert.match(task, /source="2000" target="model.maxTokens"/);
	assert.doesNotMatch(task, /target="provider"/);
	assert.match(result.stdout, /migration: updatePaths in io.example.foundry/);
	assert.match(result.stdout, /set by update path/);
	assert.doesNotMatch(result.stderr, /is deprecated/);
});

test("--json reports updatePaths as the selected source", async () => {
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		ws.oldBpmn,
		"--to",
		templateFile(FOUNDRY, "foundry-json"),
		"--dry-run",
		"--json",
	);
	assert.strictEqual(result.status, 0, result.stderr);
	const out = JSON.parse(result.stdout);
	const [r] = out.results;
	assert.strictEqual(r.status, "updated");
	assert.strictEqual(r.recipe.source, "updatePaths");
	assert.strictEqual(r.recipe.owner, "io.example.foundry");
	assert.strictEqual(r.lossless, true);
	assert.deepStrictEqual(out.warnings, []);
	assert.ok(r.report.moved.length > 0);
	assert.ok(
		r.report.moved.every((m: { source: string }) => m.source === "updatePath"),
	);
	assert.strictEqual(result.stderr, "");
});

test("an itemized loss blocks the write until --allow-lossy authorizes it", async () => {
	const { copy, content } = copyOf(ws.oldBpmn, "lossy.bpmn");
	const args = [
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(LOSSY, "lossy"),
		"--in-place",
	];
	const blocked = await run(dataDirWithCache([OLD]), ...args);
	assert.strictEqual(blocked.status, 1);
	assert.match(blocked.stderr, /--allow-lossy/);
	assert.strictEqual(readFileSync(copy, "utf-8"), content);

	const allowed = await run(dataDirWithCache([OLD]), ...args, "--allow-lossy");
	assert.strictEqual(allowed.status, 0, allowed.stderr);
	assert.match(allowed.stdout, /Maximum tokens/);
	assert.match(
		readFileSync(copy, "utf-8"),
		/modelerTemplate="io.example.lossy"/,
	);
});

test("an unknown outcome blocks the write even with --allow-lossy", async () => {
	const { copy, content } = copyOf(ws.oldBpmn, "unknown.bpmn");
	// Without the applied template, c8ctl cannot check what the paths do.
	const result = await run(
		dataDirWithCache([]),
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(FOUNDRY, "foundry-unknown"),
		"--in-place",
		"--allow-lossy",
	);
	assert.strictEqual(result.status, 1);
	assert.match(result.stderr, /cannot establish the outcome/);
	assert.strictEqual(readFileSync(copy, "utf-8"), content);
});

test("hints of a path that does not apply to the source do not hide a loss", async () => {
	// The move of provider is declared for another source template, and the
	// target default populates backend.type, so only the applied path counts.
	const unrelated = {
		...FOUNDRY,
		id: "io.example.unrelated",
		updatePaths: [
			{
				templateId: OLD.id,
				hints: FOUNDRY.updatePaths[0].hints.slice(1),
			},
			{
				templateId: "io.example.other",
				hints: [FOUNDRY.updatePaths[0].hints[0]],
			},
		],
		properties: FOUNDRY.properties.map((p) =>
			"binding" in p && "name" in p.binding && p.binding.name === "backend.type"
				? { ...p, value: "foundry" }
				: p,
		),
	};
	const { copy, content } = copyOf(ws.oldBpmn, "unrelated.bpmn");
	const args = [
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(unrelated, "unrelated"),
		"--in-place",
	];
	const blocked = await run(dataDirWithCache([OLD]), ...args);
	assert.strictEqual(blocked.status, 1);
	assert.match(blocked.stderr, /--allow-lossy/);
	assert.match(blocked.stderr, /dropped \(provider\)/);
	assert.strictEqual(readFileSync(copy, "utf-8"), content);
});

test("an untouched default the new template changes is a change, not a loss", async () => {
	// Nothing maps provider, so the library replaces the old default.
	const newDefault = {
		...V2_PATHS,
		properties: V2_PATHS.properties.map((p) =>
			"binding" in p && "name" in p.binding && p.binding.name === "provider"
				? { ...p, value: "openai" }
				: p,
		),
	};
	const { copy } = copyOf(ws.versionedBpmn, "new-default.bpmn");
	const args = ["update", V1.id, TASK, copy];
	const dataDir = dataDirWithCache([V1, newDefault]);
	const preview = await run(dataDir, ...args, "--dry-run", "--json");
	assert.strictEqual(preview.status, 0, preview.stdout + preview.stderr);
	const [r] = JSON.parse(preview.stdout).results;
	assert.strictEqual(r.lossless, true);
	assert.strictEqual(r.requiresAuthorization, false);
	const change = r.report.changed.find(
		(c: { key: string }) => c.key === "provider",
	);
	assert.deepStrictEqual(change.valueChange, { from: "azure", to: "openai" });
	assert.strictEqual(change.replaced, undefined);

	const written = await run(dataDir, ...args, "--in-place");
	assert.strictEqual(written.status, 0, written.stderr);
	assert.match(
		readFileSync(copy, "utf-8"),
		/source="openai" target="provider"/,
	);
});

test("a hint binding c8ctl cannot read is an unknown outcome", async () => {
	const { copy, content } = copyOf(ws.oldBpmn, "unreadable.bpmn");
	const unreadable = {
		...FOUNDRY,
		id: "io.example.unreadable",
		updatePaths: [
			{
				templateId: OLD.id,
				hints: [
					...FOUNDRY.updatePaths[0].hints,
					{
						from: zeebeInput("endpoint"),
						to: { type: "zeebe:calledElement", property: "processId" },
					},
				],
			},
		],
	};
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(unreadable, "unreadable"),
		"--in-place",
		"--allow-lossy",
	);
	assert.strictEqual(result.status, 1);
	assert.match(result.stderr, /cannot establish the outcome/);
	assert.match(result.stderr, /zeebe:calledElement/);
	assert.strictEqual(readFileSync(copy, "utf-8"), content);
});

test("updatePaths win over an embedded recipe and are not merged with it", async () => {
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		ws.oldBpmn,
		"--to",
		templateFile(BOTH, "both"),
	);
	assert.strictEqual(result.status, 0, result.stderr);
	assert.match(result.stdout, /source="foundry" target="backend.type"/);
	assert.doesNotMatch(result.stdout, /from-recipe/);
	assert.match(result.stderr, /migration: updatePaths in io.example.both/);
	assert.doesNotMatch(result.stderr, /is deprecated/);
});

test("an explicit --recipe overrides updatePaths, with a deprecation warning", async () => {
	const recipe = join(ws.workDir, "recipe.json");
	writeFileSync(recipe, JSON.stringify(BOTH.metadata.migratesFrom));
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		ws.oldBpmn,
		"--to",
		templateFile(BOTH, "both-recipe"),
		"--recipe",
		recipe,
		"--allow-lossy",
	);
	assert.strictEqual(result.status, 0, result.stderr);
	assert.match(result.stdout, /source="from-recipe" target="backend.type"/);
	assert.doesNotMatch(result.stdout, /source="2000"/);
	assert.match(result.stderr, /--recipe is deprecated/);
	assert.match(result.stderr, /recipe: /);
});

test("two source values moved to one field are an unknown outcome", async () => {
	const { copy, content } = copyOf(ws.oldBpmn, "colliding.bpmn");
	const colliding = {
		...FOUNDRY,
		id: "io.example.colliding",
		updatePaths: [
			{
				templateId: OLD.id,
				hints: [
					{ from: zeebeInput("endpoint"), to: zeebeInput("backend.endpoint") },
					{ from: zeebeInput("maxTokens"), to: zeebeInput("backend.endpoint") },
				],
			},
		],
	};
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(colliding, "colliding"),
		"--in-place",
		"--allow-lossy",
	);
	assert.strictEqual(result.status, 1);
	assert.match(result.stderr, /cannot establish the outcome/);
	assert.match(result.stderr, /backend\.endpoint/);
	assert.strictEqual(readFileSync(copy, "utf-8"), content);
});

test("a value mapped in place is a transformation, not a loss", async () => {
	const { copy } = copyOf(ws.oldBpmn, "in-place-map.bpmn");
	const inPlace = {
		...FOUNDRY,
		id: "io.example.in-place",
		updatePaths: [
			{
				templateId: OLD.id,
				hints: [
					{
						from: zeebeInput("provider"),
						to: zeebeInput("provider"),
						values: { azure: "foundry" },
					},
					{ from: zeebeInput("endpoint"), to: zeebeInput("backend.endpoint") },
					{ from: zeebeInput("maxTokens"), to: zeebeInput("model.maxTokens") },
				],
			},
		],
		properties: [
			...FOUNDRY.properties.filter(
				(p) =>
					!("binding" in p) ||
					!("name" in p.binding) ||
					p.binding.name !== "backend.type",
			),
			input("provider", "", { label: "Provider", group: "model" }),
		],
	};
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(inPlace, "in-place"),
		"--in-place",
	);
	assert.strictEqual(result.status, 0, result.stderr);
	assert.match(
		readFileSync(copy, "utf-8"),
		/source="foundry" target="provider"/,
	);
});

test("an embedded metadata.migratesFrom still works, with a deprecation warning", async () => {
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		ws.oldBpmn,
		"--to",
		templateFile(NEW, "new-legacy"),
	);
	assert.strictEqual(result.status, 0, result.stderr);
	assert.match(
		result.stderr,
		/metadata\.migratesFrom in io\.example\.new is deprecated/,
	);
	assert.match(result.stderr, /recipe: embedded in io.example.new/);
});

test("--json keeps stderr empty for a legacy recipe", async () => {
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		ws.oldBpmn,
		"--to",
		templateFile(NEW, "new-legacy-json"),
		"--dry-run",
		"--allow-lossy",
		"--json",
	);
	assert.strictEqual(result.stderr, "");
	const out = JSON.parse(result.stdout);
	assert.strictEqual(result.status, 0, JSON.stringify(out.results[0]));
	assert.strictEqual(out.results[0].recipe.source, "embedded");
	assert.strictEqual(out.warnings.length, 1);
	assert.match(
		out.warnings[0],
		/metadata\.migratesFrom in io\.example\.new is deprecated/,
	);
});

test("a version bump follows the target's updatePaths", async () => {
	const result = await run(
		dataDirWithCache([V1, V2_PATHS]),
		"update",
		V1.id,
		TASK,
		ws.versionedBpmn,
	);
	assert.strictEqual(result.status, 0, result.stderr);
	const task = taskXml(result.stdout, TASK);
	assert.match(task, /modelerTemplateVersion="2"/);
	assert.match(task, /source="https:\/\/v1" target="url"/);
	assert.match(result.stderr, /migration: updatePaths in io.example.versioned/);
});

test("a hint to a Hidden property moves nothing, so the source value is a loss", async () => {
	// The library does not move values into Hidden properties: the target's
	// own Hidden value populates the field instead.
	const hidden = {
		...FOUNDRY,
		id: "io.example.hidden",
		properties: FOUNDRY.properties.map((p) =>
			"binding" in p && "name" in p.binding && p.binding.name === "backend.type"
				? { ...p, type: "Hidden", value: "foundry" }
				: p,
		),
	};
	const { copy, content } = copyOf(ws.oldBpmn, "hidden.bpmn");
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(hidden, "hidden"),
		"--in-place",
	);
	assert.strictEqual(result.status, 1);
	assert.match(result.stderr, /--allow-lossy/);
	assert.match(result.stderr, /dropped \(provider\)/);
	assert.strictEqual(readFileSync(copy, "utf-8"), content);
});

test("a value moved away and back by later paths is a transformation, not a loss", async () => {
	const roundTrip = {
		...FOUNDRY,
		id: "io.example.round-trip",
		updatePaths: [
			{
				templateId: OLD.id,
				hints: [
					{
						from: zeebeInput("provider"),
						to: zeebeInput("tmp"),
						values: { azure: "foundry" },
					},
					...FOUNDRY.updatePaths[0].hints.slice(1),
				],
			},
			{
				beforeVersion: 1,
				hints: [{ from: zeebeInput("tmp"), to: zeebeInput("provider") }],
			},
		],
		properties: [
			...FOUNDRY.properties.filter(
				(p) =>
					!("binding" in p) ||
					!("name" in p.binding) ||
					p.binding.name !== "backend.type",
			),
			input("provider", "", { label: "Provider", group: "model" }),
		],
	};
	const { copy } = copyOf(ws.oldBpmn, "round-trip.bpmn");
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(roundTrip, "round-trip"),
		"--in-place",
	);
	assert.strictEqual(result.status, 0, result.stderr);
	assert.match(
		readFileSync(copy, "utf-8"),
		/source="foundry" target="provider"/,
	);
});

test("the source lineage's version paths chain into the cross-template path in one operation", async () => {
	// Like the AI Agent journey: the source is an older version, whose own
	// update path moves endpoint to url before the target's migration path
	// moves url on.
	const chained = {
		...FOUNDRY,
		id: "io.example.chained",
		updatePaths: [
			{
				templateId: V1.id,
				hints: [
					FOUNDRY.updatePaths[0].hints[0],
					{ from: zeebeInput("url"), to: zeebeInput("backend.endpoint") },
				],
			},
		],
	};
	const result = await run(
		dataDirWithCache([V1, V2_PATHS]),
		"update",
		V1.id,
		TASK,
		ws.versionedBpmn,
		"--to",
		templateFile(chained, "chained"),
	);
	assert.strictEqual(result.status, 0, result.stderr);
	const task = taskXml(result.stdout, TASK);
	assert.match(task, /modelerTemplate="io.example.chained"/);
	assert.match(task, /source="foundry" target="backend.type"/);
	assert.match(task, /source="https:\/\/v1" target="backend.endpoint"/);
	assert.doesNotMatch(task, /target="url"/);
});

/** Paths that move provider through tmp to backend.type in two steps. */
const throughTmp = ({
	id,
	tmpValues,
	properties,
}: {
	id: string;
	tmpValues?: Record<string, string>;
	properties: object[];
}) => ({
	...FOUNDRY,
	id,
	updatePaths: [
		{
			templateId: OLD.id,
			hints: [
				{
					from: zeebeInput("provider"),
					to: zeebeInput("tmp"),
					values: tmpValues,
				},
				...FOUNDRY.updatePaths[0].hints.slice(1),
			],
		},
		{
			beforeVersion: 1,
			hints: [{ from: zeebeInput("tmp"), to: zeebeInput("backend.type") }],
		},
	],
	properties,
});

test("a value moved through a Hidden property reaches the next path's destination", async () => {
	const template = throughTmp({
		id: "io.example.hidden-tmp",
		tmpValues: { azure: "foundry" },
		properties: [
			...FOUNDRY.properties,
			{ type: "Hidden", value: "x", binding: zeebeInput("tmp") },
		],
	});
	const { copy } = copyOf(ws.oldBpmn, "hidden-tmp.bpmn");
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(template, "hidden-tmp"),
		"--in-place",
	);
	assert.strictEqual(result.status, 0, result.stderr);
	assert.match(
		readFileSync(copy, "utf-8"),
		/source="foundry" target="backend.type"/,
	);
});

test("a value mapped to empty before a later path reads it is an unknown outcome", async () => {
	// The library skips a hint whose input is empty, so the default of the
	// final field remains and does not prove that the value moved.
	const template = throughTmp({
		id: "io.example.empty-tmp",
		tmpValues: { azure: "" },
		properties: FOUNDRY.properties.map((p) =>
			"binding" in p && "name" in p.binding && p.binding.name === "backend.type"
				? { ...p, value: "openai" }
				: p,
		),
	});
	const { copy, content } = copyOf(ws.oldBpmn, "empty-tmp.bpmn");
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(template, "empty-tmp"),
		"--in-place",
		"--allow-lossy",
	);
	assert.strictEqual(result.status, 1);
	assert.match(result.stderr, /cannot establish the outcome/);
	assert.strictEqual(readFileSync(copy, "utf-8"), content);
});

test("a path that maps a value in place does not change what a later path in the same step reads", async () => {
	// The library reads every hint of a step from the values before the step.
	const template = {
		...FOUNDRY,
		id: "io.example.in-place",
		updatePaths: [
			{
				templateId: OLD.id,
				hints: [
					{
						from: zeebeInput("provider"),
						to: zeebeInput("provider"),
						values: { azure: "" },
					},
					{ from: zeebeInput("provider"), to: zeebeInput("backend.type") },
					...FOUNDRY.updatePaths[0].hints.slice(1),
				],
			},
		],
	};
	const { copy } = copyOf(ws.oldBpmn, "in-place.bpmn");
	const result = await run(
		dataDirWithCache([OLD]),
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(template, "in-place"),
		"--in-place",
	);
	assert.strictEqual(result.status, 0, result.stderr);
	assert.match(
		readFileSync(copy, "utf-8"),
		/source="azure" target="backend.type"/,
	);
});

test("a value of an inactive source property is not reported as moved", async () => {
	// The library reads only the source template's active properties, so a
	// target default that equals the stale value does not prove a move.
	const conditional = {
		...OLD,
		properties: OLD.properties.map((p) => {
			if (!("binding" in p) || !("name" in p.binding)) return p;
			if (p.binding.name === "provider") return { ...p, id: "provider" };
			if (p.binding.name === "endpoint")
				return { ...p, condition: { property: "provider", equals: "openai" } };
			return p;
		}),
	};
	const template = {
		...FOUNDRY,
		id: "io.example.inactive",
		properties: FOUNDRY.properties.map((p) =>
			"binding" in p &&
			"name" in p.binding &&
			p.binding.name === "backend.endpoint"
				? { ...p, value: "https://x" }
				: p,
		),
	};
	const { copy, content } = copyOf(ws.oldBpmn, "inactive.bpmn");
	const result = await run(
		dataDirWithCache([conditional]),
		"update",
		OLD.id,
		TASK,
		copy,
		"--to",
		templateFile(template, "inactive"),
		"--in-place",
	);
	assert.notStrictEqual(result.status, 0);
	assert.match(result.stderr, /endpoint/i);
	assert.strictEqual(readFileSync(copy, "utf-8"), content);
});
