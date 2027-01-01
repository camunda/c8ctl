/**
 * Migrates one element with the template's `updatePaths`.
 *
 * The element templates library owns what `updatePaths` mean: a single
 * `applyTemplate` call moves the values the target's paths declare. This
 * module only compares the element before and after that call, so the report
 * shows what the library moved, kept and removed. It never writes a value
 * itself.
 */

import {
	type BpmnElement,
	type MigrationModeler,
	type MigrationResult,
	readAppliedTemplate,
} from "./apply.ts";
import { bindingTargetKey, type FieldKey } from "./binding.ts";
import {
	type ElementValue,
	enumerateElementValues,
	getExtensionElements,
} from "./element-values.ts";
import { emptyFacts } from "./plan.ts";
import { buildReport, type ReportFacts } from "./report.ts";
import { resolveCatalog } from "./steps.ts";
import type {
	MigrationTemplate,
	TemplateBinding,
	TemplateProperty,
	UpdatePath,
} from "./types.ts";

/** The library reads only the source template's active properties. */
type UpdatePathsModeler = MigrationModeler & {
	elementTemplates: {
		isConditionMet(
			element: BpmnElement,
			properties: TemplateProperty[],
			property: TemplateProperty,
		): boolean;
	};
};

/** A migration whose outcome the report cannot establish; never written. */
const unknownOutcome = (reason: string) =>
	new Error(
		`cannot establish the outcome of its updatePaths migration: ${reason}. Nothing was written; --allow-lossy does not authorize an unknown outcome.`,
	);

/** Whether a template declares `updatePaths`, which then own its migrations. */
export function hasUpdatePaths(template: MigrationTemplate): boolean {
	return Array.isArray(template.updatePaths);
}

const versionOf = (template: MigrationTemplate) => template.version ?? 0;

function fieldKeyOf(binding: TemplateBinding): FieldKey | undefined {
	const normalized: TemplateBinding =
		binding.type === "zeebe:taskDefinition:type"
			? { type: "zeebe:taskDefinition", property: "type" }
			: binding;
	const key = bindingTargetKey(normalized);
	return key === undefined || normalized.type === undefined
		? undefined
		: { key, bindingType: normalized.type };
}

const sameKey = (a: FieldKey, b: FieldKey) =>
	a.key === b.key && a.bindingType === b.bindingType;

const versionPaths = (
	template: MigrationTemplate | undefined,
	version: number,
) =>
	(template?.updatePaths ?? []).filter(
		(path) =>
			!path.templateId &&
			path.beforeVersion !== undefined &&
			version < path.beforeVersion,
	);

/**
 * The paths that change `source` to `target`, in the order the library
 * documents for `getUpdateSteps`: the source lineage's own update paths, then
 * the migration path for the source and the update paths declared after it.
 */
function appliedPaths(
	catalog: MigrationTemplate[],
	source: MigrationTemplate,
	target: MigrationTemplate,
): UpdatePath[] {
	if (target.id === source.id) return versionPaths(target, versionOf(source));
	const paths = target.updatePaths ?? [];
	const index = paths.findIndex((path) => path.templateId === source.id);
	if (index === -1) return [];
	const latestSource = catalog
		.filter((t) => t.id === source.id)
		.reduce((a, b) => (versionOf(b) > versionOf(a) ? b : a), source);
	return [
		...versionPaths(latestSource, versionOf(source)),
		...paths.slice(index).filter((path, i) => !i || !path.templateId),
	];
}

/**
 * Checks the outcome against the hints of the paths that applied: a source
 * value moved to a field when the hints of consecutive paths connect the two
 * and the field is populated after the library ran. Later paths read through
 * Hidden properties, but the library writes no moved value into one.
 */
function movesOf(
	paths: UpdatePath[],
	target: MigrationTemplate,
	readable: FieldKey[],
	before: ElementValue[],
	after: ElementValue[],
): ReportFacts["moved"] {
	const hidden = target.properties.flatMap((p) => {
		const key =
			p.type === "Hidden" && p.binding ? fieldKeyOf(p.binding) : undefined;
		return key ? [key] : [];
	});
	const steps = paths.map((path) =>
		(path.hints ?? []).map((hint) => {
			const from = fieldKeyOf(hint.from);
			const to = fieldKeyOf(hint.to);
			if (!from || !to) {
				throw unknownOutcome(
					`c8ctl cannot read the hint binding ${JSON.stringify(from ? hint.to : hint.from)}`,
				);
			}
			const values =
				hint.values === undefined ? [] : Object.values(hint.values);
			return { from, to, mapped: !!hint.values, empties: values.includes("") };
		}),
	);
	const populated = (place: FieldKey) =>
		after.find((v) => sameKey(v, place) && v.value !== "");
	const moves = before.flatMap((value) => {
		if (value.value === "") return [];
		const origin: FieldKey = { key: value.key, bindingType: value.bindingType };
		if (!readable.some((r) => sameKey(r, origin))) return [];
		const reached = [{ place: origin, transformed: false, empty: false }];
		// Hints of a step read the values before that step.
		for (const hints of steps) {
			const sources = reached.map((r) => ({ ...r }));
			for (const hint of hints) {
				const source = sources.find((r) => sameKey(r.place, hint.from));
				if (!source) continue;
				// The library skips a hint whose input it mapped to empty.
				if (source.empty) {
					throw unknownOutcome(
						`a value mapped to empty may feed ${hint.to.bindingType} ${hint.to.key}`,
					);
				}
				// A hint that maps values in place transforms the value it reads.
				if (sameKey(hint.from, hint.to)) {
					const self = reached.find((r) => sameKey(r.place, hint.to));
					if (self) {
						self.transformed ||= hint.mapped;
						self.empty ||= hint.empties;
					}
					continue;
				}
				const transformed = source.transformed || hint.mapped;
				// A later hint overwrites a field reached before.
				const existing = reached.find((r) => sameKey(r.place, hint.to));
				if (existing) {
					existing.transformed = transformed;
					existing.empty = hint.empties;
				} else
					reached.push({ place: hint.to, transformed, empty: hint.empties });
			}
		}
		return reached.flatMap(({ place, transformed }) => {
			if (hidden.some((h) => sameKey(h, place))) return [];
			const result = populated(place);
			const inPlace = sameKey(place, origin);
			if (
				!result ||
				(inPlace && (!transformed || result.value === value.value))
			)
				return [];
			return [{ from: origin, to: place, transformed, updatePath: true }];
		});
	});
	// The library writes the last hint that reaches a field: the others are lost.
	const collision = moves.find((a) =>
		moves.some((b) => sameKey(a.to, b.to) && !sameKey(a.from, b.from)),
	);
	if (collision) {
		throw unknownOutcome(
			`several source values move to ${collision.to.bindingType} ${collision.to.key}`,
		);
	}
	return moves;
}

function valuesOf(element: BpmnElement): ElementValue[] {
	return enumerateElementValues(getExtensionElements(element.businessObject));
}

/**
 * Apply `target` to `element` in one operation, letting the library follow
 * the `updatePaths` of `target` and of the source lineage in `templates`.
 * Throws when the outcome cannot be established: the
 * applied template is not available, or the report cannot check every
 * source value. The caller must not write the result then.
 */
export function migrateWithUpdatePaths({
	modeler,
	element,
	fromTemplate,
	sourceKnown,
	target,
	templates,
}: {
	modeler: UpdatePathsModeler;
	element: BpmnElement;
	fromTemplate: MigrationTemplate;
	sourceKnown: boolean;
	target: MigrationTemplate;
	templates: MigrationTemplate[];
}): MigrationResult {
	const applied = readAppliedTemplate(element.businessObject);
	if (
		!applied ||
		applied.id !== fromTemplate.id ||
		applied.version !== versionOf(fromTemplate)
	) {
		throw new Error(
			"Migration context does not match the element's applied template.",
		);
	}
	if (!sourceKnown) {
		throw unknownOutcome(
			`the applied template ${fromTemplate.id}@${versionOf(fromTemplate)} is not available, so its values cannot be checked`,
		);
	}
	const catalog = resolveCatalog(templates, [fromTemplate, target]);
	const before = valuesOf(element);
	const readable = fromTemplate.properties.flatMap((p) => {
		const key =
			p.binding &&
			modeler.elementTemplates.isConditionMet(
				element,
				fromTemplate.properties,
				p,
			)
				? fieldKeyOf(p.binding)
				: undefined;
		return key ? [key] : [];
	});

	modeler.elementTemplates.set(catalog);
	const current =
		modeler.elementTemplates.applyTemplate(element, target) ?? element;
	const final = readAppliedTemplate(current.businessObject);
	if (!final || final.id !== target.id || final.version !== versionOf(target)) {
		throw unknownOutcome("the target template identity was not applied");
	}

	const after = valuesOf(current);
	const moved = movesOf(
		appliedPaths(catalog, fromTemplate, target),
		target,
		readable,
		before,
		after,
	);
	const report = buildReport({
		fromTemplate,
		toTemplate: target,
		before,
		after,
		facts: { ...emptyFacts(), moved, after },
		usedRecipe: true,
		refusal: null,
		defaultsFollowTemplate: true,
	});
	if (report.skipped.unchecked.length > 0) {
		throw unknownOutcome(
			`c8ctl cannot check ${report.skipped.unchecked
				.map((f) => f.label ?? f.key)
				.join(", ")}`,
		);
	}
	return { element: current, report };
}
