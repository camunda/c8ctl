/**
 * Minimal shapes of the element template data the migration engine reads.
 * Structural on purpose: any template object that satisfies them works.
 */

export interface TemplateBinding {
	type?: string;
	name?: string;
	source?: string;
	key?: string;
	property?: string;
}

export interface TemplateProperty {
	id?: string;
	label?: string;
	group?: string;
	type?: string;
	value?: unknown;
	feel?: string;
	optional?: boolean;
	secret?: boolean;
	constraints?: {
		notEmpty?: boolean;
		pattern?: { value: string; message?: string };
		[key: string]: unknown;
	};
	choices?: { name?: string; value: string }[];
	binding?: TemplateBinding;
}

export interface MigrationTemplate {
	id: string;
	version?: number;
	name?: string;
	deprecated?: boolean | { message?: string };
	appliesTo?: string[];
	elementType?: { value: string };
	groups?: { id: string; label: string }[];
	properties: TemplateProperty[];
	metadata?: unknown;
	/** Migration paths the element templates library applies on update. */
	updatePaths?: UpdatePath[];
}

/** One entry of a template's `updatePaths`, as the element templates library reads it. */
export interface UpdatePath {
	templateId?: string;
	beforeVersion?: number;
	hints?: {
		from: TemplateBinding;
		to: TemplateBinding;
		values?: Record<string, string>;
	}[];
}
