/**
 * The migration report: what an element lost, gained and moved. Plain data;
 * rendering belongs to the caller.
 *
 * Built from the element's values before and after the migration plus what
 * the recipe steps reported, so it describes the outcome rather than the
 * intent of the recipe.
 */

import {
	bindingTargetKey,
	type FieldKey,
	findPropertiesByTarget,
	sameTarget,
} from "./binding.ts";
import type { ElementValue } from "./element-values.ts";
import {
	type MovedFact,
	normalizeDestinationValue,
	type PlanFacts,
} from "./plan.ts";
import type { Note } from "./recipe.ts";
import type {
	MigrationTemplate,
	TemplateBinding,
	TemplateProperty,
} from "./types.ts";

export interface ReportFacts extends PlanFacts {
	/**
	 * Expected stored values, including FEEL normalization. `read` is the value
	 * the first move of a lineage read from the previous step's snapshot.
	 */
	moved: (MovedFact & { value?: string; read?: string })[];
	/** Step snapshots prevent removed lineage from being revived later. */
	after?: ElementValue[];
	failedWrites?: boolean;
	/** Every field a move or set wrote in any step, kept after lineage merges. */
	written?: FieldKey[];
	/** Fields a Hidden property reset in a step, with the value they had before. */
	reset?: (FieldKey & { from: string })[];
}

export interface Field {
	key: string;
	bindingType: string | null;
	label?: string;
	/** Group ID of the template property. */
	group?: string;
	groupLabel?: string;
	propertyId?: string;
}

/**
 * Where a value on the target came from. `fixed` (a Hidden property) is not
 * reported yet, because Hidden values are left out of the report. A source
 * value that a Hidden property replaced is reported as dropped instead.
 */
export type ValueSource = "recipe" | "map" | "updatePath" | "default" | "fixed";

export interface TemplateRef {
	id: string;
	version: number;
	name?: string;
	deprecated: boolean;
}

export interface ValueChange {
	from: string;
	to: string;
	fromName?: string;
	toName?: string;
}

export interface MovedItem {
	from: Field;
	to: Field;
	/** The stored value on the target. */
	value: string;
	valueName?: string;
	/** Set when the value was rewritten on the way, or differs after the move. */
	valueChange?: ValueChange;
	source: "recipe" | "map" | "updatePath";
}

/** A step of the migration plan, in application order. */
export interface ReportStep {
	kind: "version" | "hop";
	templateId: string;
	fromVersion: number;
	toVersion: number;
	/** Added by the plan to reach a change floor; the recipe has no entries for it. */
	implicit?: true;
}

export interface MigrationReport {
	from: TemplateRef;
	to: TemplateRef;
	/** The recipe declared for this change was used. */
	usedRecipe: boolean;
	/** Why a declared recipe was not used. */
	refusal: string | null;
	steps: ReportStep[];
	dropped: (Field & {
		value: string;
		valueName?: string;
		/**
		 * Why a value whose field still exists was lost: a Hidden target
		 * property reset it, or a move or set overwrote it.
		 */
		cause?: "hidden" | "displaced";
	})[];
	added: (Field & {
		value: string;
		valueName?: string;
		source: ValueSource;
	})[];
	changed: (Field & {
		valueChange: ValueChange;
		source: ValueSource;
		/** The target template replaced a populated value, which is lost. */
		replaced?: boolean;
	})[];
	moved: MovedItem[];
	/** Values whose key and value did not change. */
	kept: Field[];
	notes: Note[];
	skipped: {
		guard: PlanFacts["guardSkipped"];
		template: PlanFacts["templateSkipped"];
		noMatch: PlanFacts["noMatch"];
		feel: PlanFacts["feelSkipped"];
		/** Fields the engine cannot read whose binding the target does not keep. */
		unchecked: Field[];
	};
	/**
	 * Nothing was dropped, overwritten, reset by a Hidden property, replaced
	 * by the target template or skipped. A change only in FEEL form ("x" to
	 * "=x") keeps the value.
	 */
	lossless: boolean;
}

function templateRef(template: MigrationTemplate): TemplateRef {
	return {
		id: template.id,
		version: template.version ?? 0,
		name: template.name,
		deprecated: Boolean(template.deprecated),
	};
}

const sameField = (a: FieldKey, b: FieldKey) =>
	a.key === b.key && a.bindingType === b.bindingType;

/** Equal, or equal up to FEEL normalization ("x" and "=x"). */
const sameOrFeel = (a: string, b: string) =>
	a === b || a === `=${b}` || b === `=${a}`;

/**
 * A skipped or unmatched mapping that read a lost value already reports it.
 * Each skipped entry stands for one lost value. Values are matched to
 * entries by augmenting paths (maximum bipartite matching), so an earlier
 * claim moves to another entry it could use when a later value needs its
 * entry: the count does not depend on the order of groups or losses.
 */
const skipClaims = (facts: ReportFacts) => {
	const groups = facts.skippedReads ?? [];
	const values: (FieldKey & { value: string })[] = [];
	const owner: (number | undefined)[] = groups.map(() => undefined);
	const same = (a: FieldKey & { value: string }, b: typeof a) =>
		sameField(a, b) && sameOrFeel(a.value, b.value);
	const assign = (v: number, seen: Set<number>): boolean => {
		for (let g = 0; g < groups.length; g++) {
			if (seen.has(g)) continue;
			if (!groups[g].some((read) => same(read, values[v]))) continue;
			seen.add(g);
			const prev = owner[g];
			if (prev === undefined || assign(prev, seen)) {
				owner[g] = v;
				return true;
			}
		}
		return false;
	};
	return (v: FieldKey & { value: string }) => {
		// The same value lost again in a later step is still one loss.
		const known = values.findIndex((c) => same(c, v));
		if (known !== -1) return owner.includes(known);
		values.push(v);
		return assign(values.length - 1, new Set());
	};
};

export function mergeFacts(all: ReportFacts[]): ReportFacts {
	let moved: ReportFacts["moved"] = [];
	let set: PlanFacts["set"] = [];
	let failedWrites = false;
	let snapshot: ElementValue[] | undefined;
	for (const facts of all) {
		// All moves read the pre-step snapshot, never another move's result.
		const priorMoved = moved;
		const priorSet = set;
		const overwritten = (field: FieldKey) =>
			facts.moved.some((move) => sameField(move.to, field)) ||
			facts.set.some((write) => sameField(write, field));
		const forwarded = (field: FieldKey) =>
			facts.moved.some((move) => sameField(move.from, field));
		failedWrites ||= priorMoved.some(
			(move) => overwritten(move.to) && !forwarded(move.to),
		);
		moved = priorMoved.filter(
			(move) => !overwritten(move.to) && !forwarded(move.to),
		);
		set = priorSet.filter((write) => !overwritten(write) && !forwarded(write));
		for (const move of facts.moved) {
			const addition = priorSet.find((write) => sameField(write, move.from));
			if (addition) {
				set.push({ ...move.to, value: move.value ?? addition.value });
			} else {
				const prior = priorMoved.find((item) => sameField(item.to, move.from));
				const read = prior
					? prior.read
					: snapshot &&
						find(snapshot, move.from.key, move.from.bindingType)?.value;
				moved.push({
					...move,
					from: prior?.from ?? move.from,
					transformed: Boolean(prior?.transformed) || move.transformed,
					...(read === undefined ? {} : { read }),
				});
			}
		}
		for (const write of facts.set) {
			moved = moved.filter((move) => !sameField(move.to, write));
			set = set.filter((prior) => !sameField(prior, write));
			set.push(write);
		}
		if (facts.after) {
			const after = facts.after;
			// A later step may store the value FEEL-wrapped, which keeps it.
			const surviving = (field: FieldKey, value: string | undefined) => {
				const actual = find(after, field.key, field.bindingType);
				// A Hidden reset is a replacement, not FEEL normalization.
				const replaced = (facts.reset ?? []).some(
					(r) => sameField(r, field) && r.from === value,
				);
				return (
					actual !== undefined &&
					(value === undefined ||
						actual.value === value ||
						(actual.value === `=${value}` && !replaced))
				);
			};
			const stored = (field: FieldKey, value: string | undefined) =>
				value === undefined
					? value
					: (find(after, field.key, field.bindingType)?.value ?? value);
			failedWrites ||=
				moved.some((move) => !surviving(move.to, move.value)) ||
				set.some((write) => !surviving(write, write.value));
			moved = moved
				.filter((move) => surviving(move.to, move.value))
				.map((move) => ({ ...move, value: stored(move.to, move.value) }));
			set = set
				.filter((write) => surviving(write, write.value))
				.map((write) => ({
					...write,
					value: stored(write, write.value) ?? write.value,
				}));
			snapshot = after;
		}
		failedWrites ||= Boolean(facts.failedWrites);
	}
	return {
		moved,
		set,
		failedWrites,
		written: all.flatMap((f) => [
			...(f.written ?? []),
			...f.moved.map((move) => move.to),
			...f.set.map(({ key, bindingType }) => ({ key, bindingType })),
		]),
		reset: all.flatMap((f) => f.reset ?? []),
		notes: all.flatMap((f) => f.notes),
		guardSkipped: all.flatMap((f) => f.guardSkipped),
		templateSkipped: all.flatMap((f) => f.templateSkipped),
		noMatch: all.flatMap((f) => f.noMatch),
		feelSkipped: all.flatMap((f) => f.feelSkipped),
		skippedReads: all.flatMap((f) => f.skippedReads ?? []),
	};
}

function propertyFor(
	template: MigrationTemplate | undefined,
	key: string,
	bindingType: string | null,
): TemplateProperty | undefined {
	return findPropertiesByTarget(
		template?.properties ?? [],
		key,
		bindingType,
	)[0];
}

function fieldOf(
	template: MigrationTemplate | undefined,
	key: string,
	bindingType: string | null,
): Field {
	const property = propertyFor(template, key, bindingType);
	const field: Field = {
		key,
		bindingType: bindingType ?? property?.binding?.type ?? null,
	};
	if (property?.label) {
		field.label = property.label;
	}
	if (property?.group) {
		field.group = property.group;
		const groupLabel = template?.groups?.find(
			(g) => g.id === property.group,
		)?.label;
		if (groupLabel) {
			field.groupLabel = groupLabel;
		}
	}
	if (property?.id) {
		field.propertyId = property.id;
	}
	return field;
}

/**
 * Sort `items` like the Modeler properties panel: by group order, then by
 * property order of `template`. Ungrouped and unknown fields go last.
 */
function inTemplateOrder<T>(
	template: MigrationTemplate | undefined,
	items: T[],
	fieldKey: (item: T) => FieldKey,
): T[] {
	const groups = template?.groups ?? [];
	const properties = template?.properties ?? [];
	const position = (item: T) => {
		const { key, bindingType } = fieldKey(item);
		const property = propertyFor(template, key, bindingType);
		const group = groups.findIndex((g) => g.id === property?.group);
		return [
			group === -1 ? groups.length : group,
			property ? properties.indexOf(property) : properties.length,
		];
	};
	return items
		.map((item) => ({ item, position: position(item) }))
		.sort(
			(a, b) => a.position[0] - b.position[0] || a.position[1] - b.position[1],
		)
		.map(({ item }) => item);
}

function choiceName(
	template: MigrationTemplate | undefined,
	field: Field,
	value: string,
): string | undefined {
	const property = propertyFor(template, field.key, field.bindingType);
	return property?.choices?.find((c) => c.value === value)?.name;
}

function find(values: ElementValue[], key: string, bindingType: string | null) {
	return values.find((v) => sameTarget(v, { key, bindingType }));
}

function isHidden(
	template: MigrationTemplate,
	key: string,
	bindingType: string,
): boolean {
	return propertyFor(template, key, bindingType)?.type === "Hidden";
}

/**
 * Hidden status across conditional duplicates, without evaluating their
 * conditions. `some` and `every` both lean toward reporting a loss.
 */
export function hiddenIn(
	template: MigrationTemplate,
	v: ElementValue,
	match: "some" | "every",
): boolean {
	const properties = findPropertiesByTarget(
		template.properties,
		v.key,
		v.bindingType,
	);
	return (
		properties.length > 0 &&
		properties[match]((property) => property.type === "Hidden")
	);
}

/**
 * Whether the value is the template's own default for its field, as the
 * Modeler stores it. Conditional duplicates must all agree, which leans toward
 * reporting a loss.
 */
function isDefaultOf(template: MigrationTemplate, v: ElementValue): boolean {
	const properties = findPropertiesByTarget(
		template.properties,
		v.key,
		v.bindingType,
	);
	return (
		properties.length > 0 &&
		properties.every((property) => {
			if (property.value === undefined || property.value === null) return false;
			const value = String(property.value);
			return (
				v.value === value ||
				v.value === normalizeDestinationValue(property, value)
			);
		})
	);
}

function withNames(
	template: MigrationTemplate | undefined,
	field: Field,
	value: string,
): { valueName?: string } {
	const name = choiceName(template, field, value);
	return name ? { valueName: name } : {};
}

export function buildReport({
	fromTemplate,
	toTemplate,
	via = [toTemplate],
	before,
	after,
	facts,
	usedRecipe,
	refusal,
	steps = [],
	lostInImplicitSteps = [],
	implicitTemplates = [],
	defaultsFollowTemplate = false,
}: {
	/** The template the element was on; a stub with no properties when it is not available. */
	fromTemplate: MigrationTemplate;
	toTemplate: MigrationTemplate;
	/** Every template the element is applied on the way, the target last. */
	via?: MigrationTemplate[];
	before: ElementValue[];
	after: ElementValue[];
	facts: ReportFacts;
	usedRecipe: boolean;
	refusal: string | null;
	steps?: ReportStep[];
	/** Values an implicit step removed, whether or not the target later defaults them. */
	lostInImplicitSteps?: ElementValue[];
	/** Templates of the implicit steps, checked for unread bindings they do not keep. */
	implicitTemplates?: MigrationTemplate[];
	/**
	 * The migration replaces an untouched source default with the target's, as
	 * the library does for `updatePaths`. A recipe carries it over instead, so
	 * losing one there is a loss.
	 */
	defaultsFollowTemplate?: boolean;
}): MigrationReport {
	const survivingMoves = facts.moved.filter((m) => {
		const source = find(before, m.from.key, m.from.bindingType);
		const target = find(after, m.to.key, m.to.bindingType);
		return (
			source !== undefined &&
			target !== undefined &&
			(m.value !== undefined
				? target.value === m.value
				: m.transformed
					? source.value === "" || target.value !== ""
					: target.value === source.value)
		);
	});
	const survivingSets = facts.set.filter(
		(s) => find(after, s.key, s.bindingType)?.value === s.value,
	);
	// A set over a prior value is reported as changed or kept, not added.
	const addedSets = survivingSets.filter(
		(s) => !find(before, s.key, s.bindingType),
	);
	// Maps read the original values; recipe moves read the post-step snapshot.
	const claimedByMap = (v: ElementValue) =>
		survivingMoves.some((m) => m.map && sameTarget(v, m.from));
	// A move claims its source only when it read the original value. An earlier
	// step may have reset the source, e.g. to a Hidden default.
	const claimedFrom = (v: ElementValue) =>
		survivingMoves.some(
			(m) =>
				sameTarget(v, m.from) && (m.read === undefined || m.read === v.value),
		);
	const claimedTo = (v: ElementValue) =>
		survivingMoves.some((m) => sameTarget(v, m.to)) ||
		addedSets.some((s) => sameTarget(v, s));

	const moved: MovedItem[] = survivingMoves.map((m) => {
		const from = fieldOf(fromTemplate, m.from.key, m.from.bindingType);
		const to = fieldOf(toTemplate, m.to.key, m.to.bindingType);
		const fromValue = find(before, m.from.key, m.from.bindingType)?.value;
		// Surviving moves always have a target value.
		const toValue = find(after, m.to.key, m.to.bindingType)?.value ?? "";
		const item: MovedItem = {
			from,
			to,
			value: toValue,
			...withNames(toTemplate, to, toValue),
			source: m.map ? "map" : m.updatePath ? "updatePath" : "recipe",
		};
		if ((m.transformed || fromValue !== toValue) && fromValue !== undefined) {
			item.valueChange = {
				from: fromValue,
				to: toValue,
				...nameOf("fromName", choiceName(fromTemplate, from, fromValue)),
				...nameOf("toName", choiceName(toTemplate, to, toValue)),
			};
		}
		return item;
	});

	// A move whose destination the Modeler removed (an inactive conditional
	// binding) lost its value even when another move still claims the source.
	const lostBySource = (v: ElementValue) =>
		facts.moved.some(
			(m) =>
				!survivingMoves.includes(m) &&
				sameTarget(v, m.from) &&
				find(after, m.to.key, m.to.bindingType) === undefined,
		);
	// A populated value still bound after the migration can be lost too: a
	// Hidden target property resets it, or a move or set writes over it in
	// any step.
	const written = [
		...(facts.written ?? []),
		...facts.moved.map((m) => m.to),
		...facts.set,
	];
	const causeOf = (v: ElementValue): "hidden" | "displaced" | undefined => {
		const actual = find(after, v.key, v.bindingType);
		if (!actual || actual.value === v.value || claimedFrom(v)) return;
		if (written.some((w) => sameTarget(v, w))) return "displaced";
		// An intermediate step may reset the value even when the final
		// template binds it as editable again.
		const reset =
			hiddenIn(toTemplate, v, "some") ||
			(facts.reset ?? []).some((r) => sameTarget(v, r) && r.from === v.value);
		if (reset && !hiddenIn(fromTemplate, v, "every")) return "hidden";
	};
	const readBySkip = skipClaims(facts);
	// A lost value a skipped or unmatched mapping read is reported there, once.
	const droppedValues = before.filter(
		(v) =>
			v.value !== "" &&
			(causeOf(v) ||
				(!claimedFrom(v) && !find(after, v.key, v.bindingType)) ||
				lostBySource(v)) &&
			!readBySkip(v),
	);
	const dropped: MigrationReport["dropped"] = [
		...droppedValues,
		...lostInImplicitSteps.filter(
			(v) =>
				!find(droppedValues, v.key, v.bindingType) &&
				// A surviving map that carries the original value on is not a loss.
				!(
					claimedByMap(v) &&
					sameOrFeel(find(before, v.key, v.bindingType)?.value ?? "", v.value)
				) &&
				// A skipped mapping that read this value already reports it.
				!readBySkip(v),
		),
	].map((v) => {
		const cause = causeOf(v);
		const field = fieldOf(fromTemplate, v.key, v.bindingType);
		return {
			...field,
			value: v.value,
			...withNames(fromTemplate, field, v.value),
			...(cause ? { cause } : {}),
		};
	});

	const added: MigrationReport["added"] = after
		.filter(
			(v) =>
				v.value !== "" &&
				!find(before, v.key, v.bindingType) &&
				!isHidden(toTemplate, v.key, v.bindingType) &&
				!claimedTo(v),
		)
		.map((v) => {
			const field = fieldOf(toTemplate, v.key, v.bindingType);
			return {
				...field,
				value: v.value,
				...withNames(toTemplate, field, v.value),
				source: "default",
			};
		});

	for (const s of addedSets) {
		const field = fieldOf(toTemplate, s.key, s.bindingType);
		const actual = find(after, s.key, s.bindingType)?.value ?? "";
		added.push({
			...field,
			value: actual,
			...withNames(toTemplate, field, actual),
			source: "recipe",
		});
	}

	const changed: MigrationReport["changed"] = after
		.filter((v) => {
			const prior = find(before, v.key, v.bindingType);
			return (
				prior !== undefined &&
				prior.value !== v.value &&
				!claimedTo(v) &&
				!isHidden(toTemplate, v.key, v.bindingType)
			);
		})
		.map((v) => {
			const prior = find(before, v.key, v.bindingType);
			const field = fieldOf(toTemplate, v.key, v.bindingType);
			const fromValue = prior?.value ?? "";
			return {
				...field,
				valueChange: {
					from: fromValue,
					to: v.value,
					...nameOf("fromName", choiceName(fromTemplate, field, fromValue)),
					...nameOf("toName", choiceName(toTemplate, field, v.value)),
				},
				source: survivingSets.some((s) => sameTarget(v, s))
					? "recipe"
					: "default",
			};
		});

	// A populated value the target template replaced with a different value
	// is lost, unless only FEEL normalization changed it ("x" to "=x").
	// A value a Hidden source property fixed was never the user's, and one a
	// surviving move or map carries elsewhere is preserved there.
	const replacedByDefault = (c: MigrationReport["changed"][number]) => {
		const prior = find(before, c.key, c.bindingType);
		return (
			c.source === "default" &&
			prior !== undefined &&
			prior.value !== "" &&
			c.valueChange.to !== `=${prior.value}` &&
			!claimedFrom(prior) &&
			!hiddenIn(fromTemplate, prior, "every") &&
			!(defaultsFollowTemplate && isDefaultOf(fromTemplate, prior)) &&
			// Already reported as dropped (e.g. an intermediate Hidden reset),
			// possibly in the FEEL form an earlier step stored it in: one lost
			// value, counted once.
			!dropped.some(
				(d) =>
					d.key === prior.key &&
					d.bindingType === prior.bindingType &&
					sameOrFeel(d.value, prior.value),
			) &&
			// Already reported as a skipped mapping that read this value.
			!readBySkip(prior)
		);
	};

	// Evaluated once: a replacement a skipped entry claims consumes that entry.
	const replaced = new Set(changed.filter(replacedByDefault));

	const kept = after
		.filter(
			(v) =>
				v.value !== "" &&
				find(before, v.key, v.bindingType)?.value === v.value &&
				!claimedTo(v) &&
				!isHidden(toTemplate, v.key, v.bindingType),
		)
		.map((v) => fieldOf(toTemplate, v.key, v.bindingType));

	const skipped = {
		guard: facts.guardSkipped,
		template: facts.templateSkipped,
		noMatch: facts.noMatch,
		feel: facts.feelSkipped,
		unchecked: [...via, ...implicitTemplates]
			.flatMap((template) => uncheckedFields(fromTemplate, [template]))
			.filter(
				(f, i, all) =>
					all.findIndex(
						(g) => g.key === f.key && g.bindingType === f.bindingType,
					) === i,
			),
	};

	return {
		from: templateRef(fromTemplate),
		to: templateRef(toTemplate),
		usedRecipe,
		refusal,
		steps,
		dropped: inTemplateOrder(fromTemplate, dropped, (item) => item),
		added: inTemplateOrder(toTemplate, added, (item) => item),
		changed: inTemplateOrder(
			toTemplate,
			changed.map((c) => (replaced.has(c) ? { ...c, replaced: true } : c)),
			(item) => item,
		),
		moved: inTemplateOrder(toTemplate, moved, (item) => item.to),
		kept: inTemplateOrder(toTemplate, kept, (item) => item),
		notes: facts.notes,
		skipped,
		lossless:
			!facts.failedWrites &&
			survivingMoves.length ===
				facts.moved.filter((move) =>
					find(before, move.from.key, move.from.bindingType),
				).length &&
			survivingSets.length === facts.set.length &&
			dropped.length === 0 &&
			replaced.size === 0 &&
			skipped.guard.length === 0 &&
			skipped.template.length === 0 &&
			skipped.noMatch.length === 0 &&
			skipped.unchecked.length === 0,
	};
}

/**
 * Editable source fields under a binding type the engine does not read. The
 * Modeler keeps such a value only when every applied template binds it
 * identically and not as Hidden, so any other case may lose a value the
 * report cannot see.
 */
function uncheckedFields(
	fromTemplate: MigrationTemplate,
	via: MigrationTemplate[],
): Field[] {
	return fromTemplate.properties
		.filter(
			(p) =>
				p.binding &&
				p.type !== "Hidden" &&
				bindingTargetKey(p.binding) === undefined &&
				via.some(
					(template) =>
						!template.properties.some(
							(t) => t.type !== "Hidden" && sameBinding(t.binding, p.binding),
						),
				),
		)
		.map((p) => {
			const binding: Record<string, unknown> = { ...p.binding };
			const field: Field = {
				key: String(binding.name ?? binding.property ?? p.id ?? ""),
				bindingType: p.binding?.type ?? null,
			};
			if (p.label) field.label = p.label;
			if (p.id) field.propertyId = p.id;
			return field;
		});
}

function sameBinding(
	a: TemplateBinding | undefined,
	b: TemplateBinding | undefined,
): boolean {
	if (!a || !b) return false;
	const x: Record<string, unknown> = { ...a };
	const y: Record<string, unknown> = { ...b };
	const keys = Object.keys(x);
	return (
		keys.length === Object.keys(y).length && keys.every((k) => x[k] === y[k])
	);
}

function nameOf(
	field: "fromName" | "toName",
	name: string | undefined,
): { fromName?: string; toName?: string } {
	return name === undefined ? {} : { [field]: name };
}
