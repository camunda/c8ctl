/**
 * Profile services: list, get, add, update, remove.
 *
 * c8ctl profiles live in `profiles.json` in `ctx.dataDir`; Desktop
 * Modeler connections are read from `settings.json` in `ctx.modelerDir`
 * and are read-only. Results never contain secrets.
 */

import type { C8ctlContext } from "../core/index.ts";
import {
	addProfile as addStoredProfile,
	C8ctlError,
	CAMUNDA_AUTH_STRATEGIES,
	type CamundaAuthStrategy,
	type Connection,
	connectionToProfile,
	effectiveAuthStrategy,
	findTakenOverProfile,
	getProfile as getStoredProfile,
	isModelerImported,
	isRecord,
	isTargetType,
	loadBridgedModelerConnections,
	loadModelerConnections,
	loadProfiles,
	MODELER_PREFIX,
	type Profile,
	removeStoredProfile,
	saveProfiles,
	TARGET_TYPES,
	type TargetType,
	throwIfCancelled,
} from "../core/index.ts";

/** A profile without its secrets (client secret, password, headers). */
export interface ProfileSummary {
	/** Display name; `modeler:<name>` for a Modeler connection. */
	name: string;
	/** What a host passes as `target.profile`: the c8ctl profile name,
	 *  or `modeler:<connection id>`. */
	ref: string;
	source: "c8ctl" | "modeler";
	baseUrl: string;
	/** The id a host stored with the profile. */
	id?: string;
	targetType?: TargetType;
	operateUrl?: string;
	tasklistUrl?: string;
	/** The profile's default tenant. */
	tenantId?: string;
	/** The auth strategy the cluster client uses for this profile. */
	authStrategy: CamundaAuthStrategy;
	clientId?: string;
	oAuthUrl?: string;
	audience?: string;
	scope?: string;
	username?: string;
	/** Whether a client secret is stored; its value is never returned. */
	hasClientSecret?: boolean;
	/** Whether a password is stored; its value is never returned. */
	hasPassword?: boolean;
}

/** A c8ctl profile to save, including its secrets. */
export interface ProfileInput {
	name: string;
	baseUrl: string;
	/** A stable id, kept across renames; generated when left out. Cannot
	 *  change later. */
	id?: string;
	targetType?: TargetType;
	operateUrl?: string;
	tasklistUrl?: string;
	/** The profile's default tenant. */
	tenantId?: string;
	clientId?: string;
	clientSecret?: string;
	audience?: string;
	oAuthUrl?: string;
	scope?: string;
	username?: string;
	password?: string;
	/** HTTP headers sent with every request, e.g. a gateway API key. */
	headers?: Record<string, string>;
	/** Use `baseUrl` exactly as given; c8ctl appends no `/v2`. */
	exactBaseUrl?: boolean;
	/** Wins over the strategy derived from the credentials. */
	authStrategy?: CamundaAuthStrategy;
}

export type ListProfilesInput = Record<string, never>;

export interface ProfileNameInput {
	/** A c8ctl profile name, or a Modeler connection as `modeler:<name or id>`. */
	name: string;
}

export interface AddProfileInput {
	profile: ProfileInput;
	/** Replace a profile with the same name. Default: `false`, an
	 *  existing name is a `profile-exists` error. A replaced profile keeps
	 *  its `id` unless `profile.id` is given. */
	replace?: boolean;
}

/**
 * Changes to a profile: a field left out stays as it is, `null` removes
 * it. `name` renames the profile. `id` can only be set on a profile that
 * has none.
 */
export type ProfileUpdate = {
	[K in keyof ProfileInput]?: ProfileInput[K] | null;
};

export interface UpdateProfileInput {
	/** The c8ctl profile to change. */
	name: string;
	profile: ProfileUpdate;
}

/** `fields` without its undefined entries. */
function defined<T extends object>(fields: T): Partial<T> {
	const result: Partial<T> = {};
	for (const key in fields) {
		if (fields[key] !== undefined) result[key] = fields[key];
	}
	return result;
}

function summarize(
	profile: Profile,
	identity: Pick<ProfileSummary, "name" | "ref" | "source">,
): ProfileSummary {
	return {
		...identity,
		baseUrl: profile.baseUrl,
		authStrategy: effectiveAuthStrategy(profile),
		...defined({
			id: profile.id,
			targetType: profile.targetType,
			operateUrl: profile.operateUrl,
			tasklistUrl: profile.tasklistUrl,
			tenantId: profile.defaultTenantId,
			clientId: profile.clientId,
			oAuthUrl: profile.oAuthUrl,
			audience: profile.audience,
			scope: profile.scope,
			username: profile.username,
			hasClientSecret: profile.clientSecret ? true : undefined,
			hasPassword: profile.password ? true : undefined,
		}),
	};
}

function c8ctlSummary(profile: Profile): ProfileSummary {
	return summarize(profile, {
		name: profile.name,
		ref: profile.name,
		source: "c8ctl",
	});
}

function modelerSummary(connection: Connection): ProfileSummary {
	const profile = connectionToProfile(connection);
	return summarize(profile, {
		name: `${MODELER_PREFIX}${profile.name}`,
		ref: `${MODELER_PREFIX}${connection.id}`,
		source: "modeler",
	});
}

function requireName(name: string, field: string): void {
	if (typeof name !== "string" || name.trim() === "") {
		throw new C8ctlError("invalid-input", "Profile name must not be empty.", {
			field,
		});
	}
}

/**
 * Check the name of a c8ctl profile to add: not empty, and not in the
 * namespace reserved for Modeler connections.
 */
export function validateProfileName(
	name: string,
	field = "profile.name",
): void {
	requireName(name, field);
	if (name.startsWith(MODELER_PREFIX)) {
		throw new C8ctlError(
			"invalid-input",
			`Profile names cannot start with "${MODELER_PREFIX}" - this prefix is reserved for Camunda Modeler connections`,
			{ field },
		);
	}
}

function profileNotFound(name: string): C8ctlError {
	return new C8ctlError("profile-not-found", `Profile '${name}' not found`, {
		field: "name",
		details: { profile: name },
	});
}

/**
 * All c8ctl profiles, then the Modeler connections c8ctl still offers:
 * none once the Modeler imported them, and none a profile took over.
 */
export async function listProfiles(
	_input: ListProfilesInput = {},
	ctx: C8ctlContext = {},
): Promise<{ items: ProfileSummary[] }> {
	const profiles = loadProfiles(ctx.dataDir);
	return {
		items: [
			...profiles.map(c8ctlSummary),
			...loadBridgedModelerConnections(profiles, ctx.modelerDir).map(
				modelerSummary,
			),
		],
	};
}

/**
 * A profile by the name a `target.profile` accepts: a c8ctl profile name,
 * or a Modeler connection's name or id, with or without `modeler:`.
 */
export async function getProfile(
	input: ProfileNameInput,
	ctx: C8ctlContext = {},
): Promise<ProfileSummary> {
	requireName(input.name, "name");
	const profile = getStoredProfile(input.name, ctx.dataDir);
	if (profile) {
		return c8ctlSummary(profile);
	}
	const modelerName = input.name.startsWith(MODELER_PREFIX)
		? input.name.slice(MODELER_PREFIX.length)
		: input.name;
	const connection = loadModelerConnections(ctx.modelerDir).find(
		(c) => c.name === modelerName || c.id === modelerName,
	);
	if (connection) {
		const takenOver = findTakenOverProfile(connection, ctx.dataDir);
		if (takenOver) {
			return c8ctlSummary(takenOver);
		}
		if (!isModelerImported(ctx.modelerDir)) {
			return modelerSummary(connection);
		}
	}
	throw profileNotFound(input.name);
}

const STRING_FIELDS = [
	"id",
	"operateUrl",
	"tasklistUrl",
	"tenantId",
	"clientId",
	"clientSecret",
	"audience",
	"oAuthUrl",
	"scope",
	"username",
	"password",
] as const;

/** The fields `ProfileInput` stores; other properties are dropped. */
const STORED_FIELDS = new Set<string>([
	"name",
	"baseUrl",
	"targetType",
	...STRING_FIELDS,
	"headers",
	"exactBaseUrl",
	"authStrategy",
]);

function invalidField(field: string, message: string): C8ctlError {
	return new C8ctlError("invalid-input", message, {
		field: `profile.${field}`,
	});
}

/**
 * Reject values that would make profiles.json unreadable: a file with a
 * malformed profile is treated as corrupt. Hosts may call from JavaScript,
 * so every field is checked at runtime.
 */
function validateProfileFields(value: unknown): asserts value is ProfileInput {
	if (!isRecord(value)) {
		throw new C8ctlError("invalid-input", "Profile must be an object.", {
			field: "profile",
		});
	}
	const profile = value;
	if (typeof profile.name !== "string") {
		throw invalidField("name", "Profile name must not be empty.");
	}
	if (typeof profile.baseUrl !== "string" || profile.baseUrl.trim() === "") {
		throw invalidField("baseUrl", "Base URL must not be empty.");
	}
	for (const field of STRING_FIELDS) {
		const value = profile[field];
		if (value !== undefined && typeof value !== "string") {
			throw invalidField(field, `'${field}' must be a string.`);
		}
	}
	if (profile.targetType !== undefined && !isTargetType(profile.targetType)) {
		throw invalidField(
			"targetType",
			`'targetType' must be one of ${Object.values(TARGET_TYPES).join(", ")}.`,
		);
	}
	if (
		profile.exactBaseUrl !== undefined &&
		typeof profile.exactBaseUrl !== "boolean"
	) {
		throw invalidField("exactBaseUrl", "'exactBaseUrl' must be a boolean.");
	}
	if (
		profile.headers !== undefined &&
		!(
			isRecord(profile.headers) &&
			Object.values(profile.headers).every((v) => typeof v === "string")
		)
	) {
		throw invalidField(
			"headers",
			"'headers' must map header names to string values.",
		);
	}
	if (
		profile.authStrategy !== undefined &&
		!CAMUNDA_AUTH_STRATEGIES.some((s) => s === profile.authStrategy)
	) {
		throw invalidField(
			"authStrategy",
			`'authStrategy' must be one of ${CAMUNDA_AUTH_STRATEGIES.join(", ")}.`,
		);
	}
}

/** Save a c8ctl profile. */
export async function addProfile(
	input: AddProfileInput,
	ctx: C8ctlContext = {},
): Promise<{ name: string }> {
	throwIfCancelled(ctx);
	const { profile } = input;
	validateProfileName(profile.name);
	validateProfileFields(profile);
	const existing = getStoredProfile(profile.name, ctx.dataDir);
	if (!input.replace && existing) {
		throw profileExists(profile.name);
	}
	addStoredProfile(toStored(profile), ctx.dataDir);
	return { name: profile.name };
}

/**
 * Change a c8ctl profile. Secrets that the update leaves out are kept, so
 * a host can edit a profile without reading its secrets. A renamed profile
 * keeps its `id` and its place in the list. Modeler connections are
 * read-only.
 */
export async function updateProfile(
	input: UpdateProfileInput,
	ctx: C8ctlContext = {},
): Promise<{ name: string }> {
	throwIfCancelled(ctx);
	requireName(input.name, "name");
	if (input.name.startsWith(MODELER_PREFIX)) {
		throw new C8ctlError(
			"invalid-input",
			"Cannot update Modeler profiles via c8ctl",
			{ field: "name" },
		);
	}
	if (!isRecord(input.profile)) {
		throw new C8ctlError("invalid-input", "Profile update must be an object.", {
			field: "profile",
		});
	}
	const update: Record<string, unknown> = input.profile;
	const profiles = loadProfiles(ctx.dataDir);
	const index = profiles.findIndex((p) => p.name === input.name);
	if (index < 0) {
		throw profileNotFound(input.name);
	}
	const currentId = profiles[index].id;
	if (
		update.id !== undefined &&
		(currentId !== undefined ? update.id !== currentId : update.id === null)
	) {
		throw invalidField("id", "The id of a profile cannot change.");
	}
	const merged: Record<string, unknown> = { ...toInput(profiles[index]) };
	for (const [key, value] of Object.entries(update)) {
		if (!STORED_FIELDS.has(key) || value === undefined) continue;
		if (value === null) {
			delete merged[key];
		} else {
			merged[key] = value;
		}
	}
	validateProfileFields(merged);
	if (merged.name !== input.name) {
		validateProfileName(merged.name);
		if (profiles.some((p) => p.name === merged.name)) {
			throw profileExists(merged.name);
		}
	}
	profiles[index] = { ...unknownFields(profiles[index]), ...toStored(merged) };
	saveProfiles(profiles, ctx.dataDir);
	return { name: merged.name };
}

function profileExists(name: string): C8ctlError {
	return new C8ctlError("profile-exists", `Profile '${name}' already exists`, {
		field: "profile.name",
		details: { profile: name },
	});
}

/** The stored form of a profile, in the input's field order. */
function toStored(profile: ProfileInput): Profile {
	const stored: Profile = { name: profile.name, baseUrl: profile.baseUrl };
	for (const [key, value] of Object.entries(profile)) {
		if (!STORED_FIELDS.has(key) || value === undefined) continue;
		if (key === "tenantId") {
			stored.defaultTenantId = profile.tenantId;
		} else if (key !== "name" && key !== "baseUrl") {
			Object.assign(stored, { [key]: value });
		}
	}
	return stored;
}

/**
 * The fields of a stored profile that this c8ctl version does not know,
 * e.g. ones a newer version added. An update keeps them.
 */
function unknownFields(profile: Profile): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(profile).filter(
			([key]) => !STORED_FIELDS.has(key) && key !== "defaultTenantId",
		),
	);
}

/** The input form of a stored profile. */
function toInput(profile: Profile): ProfileInput {
	const { defaultTenantId, ...rest } = profile;
	return { ...rest, ...defined({ tenantId: defaultTenantId }) };
}

/** Remove a c8ctl profile. Modeler connections are read-only. */
export async function removeProfile(
	input: ProfileNameInput,
	ctx: C8ctlContext = {},
): Promise<{ name: string }> {
	throwIfCancelled(ctx);
	requireName(input.name, "name");
	if (input.name.startsWith(MODELER_PREFIX)) {
		throw new C8ctlError(
			"invalid-input",
			"Cannot remove Modeler profiles via c8ctl",
			{ field: "name" },
		);
	}
	if (!removeStoredProfile(input.name, ctx.dataDir)) {
		throw profileNotFound(input.name);
	}
	return { name: input.name };
}
