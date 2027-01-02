/**
 * Profile management commands
 * c8ctl profiles are stored in DATA_DIR/c8ctl/profiles.json
 * Modeler connections are read from settings.json (read-only) with "modeler:" prefix
 */

import { existsSync, readFileSync } from "node:fs";
import {
	C8ctlError,
	c8ctl,
	clearActiveProfile,
	DEFAULT_PROFILE,
	envVarsToProfile,
	getAllProfiles,
	getLogger,
	getProfileOrModeler,
	getUserDataDir,
	hasAnyStoredLogin,
	hasCamundaEnvVars,
	isActiveProfile,
	MODELER_PREFIX,
	type Profile,
	parseEnvFile,
	parseHeaderFlags,
	profileToClusterConfig,
	redactUrl,
	resolveEnvBaseUrl,
	type SortOrder,
	sanitizeTerminalText,
	sortTableData,
} from "../core/index.ts";
import {
	confirm,
	defineCommand,
	describeLoginTargets,
	loginTargetForProfile,
	loginTargetOf,
	select,
	showLoginTarget,
} from "../framework/index.ts";
import {
	addProfile as addProfileService,
	listProfiles as listProfilesService,
	type ProfileInput,
	removeProfile as removeProfileService,
	validateProfileName,
} from "../services/index.ts";

/**
 * A base URL safe to print: one that may carry credentials, a query or a
 * fragment is redacted; any other is shown as stored.
 */
function safeUrl(url: string): string {
	return /[@?#]/.test(url) ? redactUrl(url) : url;
}

/**
 * List all profiles (c8ctl + Modeler)
 */
interface ListProfilesOptions {
	sortBy?: string;
	sortOrder?: SortOrder;
	limit?: number;
	all?: boolean;
	between?: string;
	dateField?: string;
}

async function listProfiles(options: ListProfilesOptions = {}): Promise<void> {
	const logger = getLogger();
	// Profiles have no dates, so a date filter cannot apply: reject it rather
	// than silently listing every profile.
	if (options.between !== undefined || options.dateField !== undefined) {
		throw new C8ctlError(
			"invalid-input",
			"list profiles does not support --between or --dateField: profiles have no date fields",
			{ field: options.between !== undefined ? "between" : "dateField" },
		);
	}
	const { items: profiles } = await listProfilesService({}, {});

	if (profiles.length === 0) {
		logger.info("No profiles configured", { essential: true });
		logger.info("");
		logger.info(
			"Add a profile with: c8ctl add profile <name> --baseUrl <cluster-url>",
		);
		logger.info(
			'Or configure connections in Camunda Modeler and they will appear with "modeler:" prefix.',
		);
		return;
	}

	type ProfileTableRow = {
		Name: string;
		URL: string;
		Tenant: string;
		Source: string;
	};

	// Mark the profile the session resolves to, as commands do: a
	// `modeler:<name>` session resolves to the profile that took the
	// connection over, which is listed under its own name.
	const { activeProfile } = c8ctl;
	const activeName =
		activeProfile == null
			? undefined
			: (getProfileOrModeler(activeProfile)?.name ?? activeProfile);
	const rows: ProfileTableRow[] = profiles.map((profile) => ({
		Name: profile.name,
		URL: profile.baseUrl ? safeUrl(profile.baseUrl) : "(not set)",
		Tenant: profile.tenantId || "<default>",
		Source: profile.source === "modeler" ? "Modeler" : "c8ctl",
	}));
	// Sort on the plain names, before the active marker is added.
	const sorted = sortTableData(rows, options.sortBy, logger, options.sortOrder);
	const limited =
		options.all || options.limit === undefined
			? sorted
			: sorted.slice(0, options.limit);
	const tableData = limited.map((row) =>
		row.Name === activeName ? { ...row, Name: `* ${row.Name}` } : row,
	);

	logger.table(tableData);

	// On stderr, so the table and the JSON rows keep their columns. Without any
	// login, the profiles are not read again.
	const listed = new Set(limited.map((row) => row.Name));
	const shown = hasAnyStoredLogin(getUserDataDir())
		? getAllProfiles().filter((p) => listed.has(p.name))
		: [];
	const logins = await describeLoginTargets(
		shown.map((p) => loginTargetOf(profileToClusterConfig(p))),
	);
	for (const [i, login] of logins.entries()) {
		if (!login) continue;
		logger.info(
			sanitizeTerminalText(
				`Profile '${shown[i].name}' uses the login of ${login}`,
			),
			{ stream: "stderr" },
		);
	}

	// Show hint about read-only Modeler profiles
	const hasModelerProfiles = profiles.some((p) => p.source === "modeler");
	if (hasModelerProfiles) {
		logger.info("");
		logger.info(
			`Note: Modeler profiles (prefixed with "${MODELER_PREFIX}") are read-only. Manage them in Camunda Modeler.`,
		);
	}
}

interface AddProfileOptions {
	url?: string;
	clientId?: string;
	clientSecret?: string;
	audience?: string;
	oauthUrl?: string;
	scope?: string;
	username?: string;
	password?: string;
	tenantId?: string;
	envFile?: string;
	fromEnv?: boolean;
	headers?: string[];
	exactBaseUrl?: boolean;
}

/**
 * Describe the auth type of a profile for user feedback.
 */
function describeAuth(profile: Profile): string {
	if (profile.authStrategy === "NONE") return "None";
	if (profile.authStrategy === "BASIC") return "Basic auth";
	if (profile.authStrategy === "OAUTH") return "OAuth (client credentials)";
	if (profile.clientId && profile.clientSecret)
		return "OAuth (client credentials)";
	if (profile.username && profile.password) return "Basic auth";
	return "None";
}

/** The service input for a profile in the stored format. */
function toProfileInput(profile: Profile): ProfileInput {
	const { defaultTenantId, ...rest } = profile;
	return { ...rest, tenantId: defaultTenantId };
}

/**
 * Add a c8ctl profile
 */
async function addProfile(
	name: string,
	options: AddProfileOptions,
): Promise<void> {
	const logger = getLogger();

	// Prevent adding profiles with "modeler:" prefix
	if (name.startsWith(MODELER_PREFIX)) {
		logger.info(
			"Please choose a different name or manage this profile in Camunda Modeler",
			{ essential: true },
		);
	}
	validateProfileName(name, "name");
	const save = (profile: Profile) =>
		addProfileService({ profile: toProfileInput(profile), replace: true }, {});

	let profile: Profile;

	if (options.envFile && options.fromEnv) {
		throw new Error(
			"Cannot use --from-file and --from-env together. Choose one.",
		);
	}

	// --header/--exactBaseUrl apply regardless of how the rest of the
	// profile is populated (manual flags, --from-file, or --from-env).
	const headers = options.headers?.length
		? parseHeaderFlags(options.headers)
		: undefined;
	const exactBaseUrl = options.exactBaseUrl || undefined;

	if (options.envFile) {
		// --from-file: read a .env file and map CAMUNDA_* vars to profile fields
		if (!existsSync(options.envFile)) {
			throw new Error(`File not found: ${options.envFile}`);
		}
		const content = readFileSync(options.envFile, "utf-8");
		const vars = parseEnvFile(content);
		profile = { ...envVarsToProfile(name, vars), headers, exactBaseUrl };
		if (!profile.baseUrl) {
			logger.info(
				"The .env file must contain at least CAMUNDA_BASE_URL (or CAMUNDA_REST_ADDRESS).",
				{
					essential: true,
				},
			);
			throw new Error(
				`CAMUNDA_BASE_URL (or CAMUNDA_REST_ADDRESS) not found in ${options.envFile}`,
			);
		}
		await save(profile);
		logger.success(`Profile '${name}' added (from ${options.envFile})`);
		logger.info(`  Base URL: ${safeUrl(profile.baseUrl)}`);
		logger.info(`  Auth: ${describeAuth(profile)}`);
	} else if (options.fromEnv) {
		// --from-env: read from current process environment
		profile = { ...envVarsToProfile(name, process.env), headers, exactBaseUrl };
		if (!profile.baseUrl) {
			logger.info(
				"Set CAMUNDA_BASE_URL (or CAMUNDA_REST_ADDRESS) before using --from-env.",
				{
					essential: true,
				},
			);
			throw new Error(
				"CAMUNDA_BASE_URL (or CAMUNDA_REST_ADDRESS) not set in environment",
			);
		}
		await save(profile);
		logger.success(`Profile '${name}' added (from environment)`);
		logger.info(`  Base URL: ${safeUrl(profile.baseUrl)}`);
		logger.info(`  Auth: ${describeAuth(profile)}`);
	} else {
		// Manual flags
		profile = {
			name,
			baseUrl: options.url || "http://localhost:8080/v2",
			headers,
			exactBaseUrl,
			clientId: options.clientId,
			clientSecret: options.clientSecret,
			audience: options.audience,
			oAuthUrl: options.oauthUrl,
			scope: options.scope,
			username: options.username,
			password: options.password,
			defaultTenantId: options.tenantId,
		};
		await save(profile);
		logger.success(`Profile '${name}' added`);
	}

	// A replaced profile keeps its login, which wins over the auth shown above.
	if (options.envFile || options.fromEnv)
		await showLoginTarget(logger, loginTargetForProfile(name));

	if (profile.headers && Object.keys(profile.headers).length > 0) {
		logger.info(`  Headers: ${Object.keys(profile.headers).join(", ")}`);
	}
	if (profile.exactBaseUrl) {
		logger.info("  Base URL used exactly as given (no /v2 suffix appended)");
	}
}

/**
 * Remove a c8ctl profile
 */
async function removeProfile(name: string): Promise<void> {
	const logger = getLogger();

	// Modeler profiles are read-only; the service rejects them.
	if (name.startsWith(MODELER_PREFIX)) {
		logger.info("Manage Modeler connections directly in Camunda Modeler", {
			essential: true,
		});
	}

	const active = isActiveProfile(name);
	await removeProfileService({ name }, {});
	// The session must not point at a profile that no longer exists.
	if (active) {
		clearActiveProfile();
	}
	logger.success(`Profile '${name}' removed`);
}

/**
 * Show which profile is currently active
 */
async function whichProfile(): Promise<void> {
	const logger = getLogger();
	// The profile name is the command's answer, so --quiet keeps it.
	const say = (message: string) =>
		logger.info(message, { essential: true, stream: "stdout" });
	const active = c8ctl.activeProfile;
	if (!active) {
		const hasBaseUrl = !!resolveEnvBaseUrl();
		if (hasBaseUrl) {
			say("(none — CAMUNDA_* env vars will be used)");
			return;
		}
		if (hasCamundaEnvVars()) {
			say(
				`${DEFAULT_PROFILE} (default — CAMUNDA_* env vars detected but incomplete; set CAMUNDA_BASE_URL or CAMUNDA_REST_ADDRESS to use them)`,
			);
		} else {
			say(`${DEFAULT_PROFILE} (default)`);
		}
		await showLoginTarget(logger, loginTargetForProfile(DEFAULT_PROFILE));
		return;
	}
	say(active);
	await showLoginTarget(logger, loginTargetForProfile(active));
}

// ─── defineCommand wrappers ──────────────────────────────────────────────────

export const whichProfileCommand = defineCommand(
	"which",
	"profile",
	async () => {
		await whichProfile();
		return { kind: "none" };
	},
);

export const removeProfileCommand = defineCommand(
	"remove",
	"profile",
	async (ctx, flags, args) => {
		let name = args.name;

		if (flags.none) {
			if (name) {
				throw new Error(
					"Cannot combine a profile name with --none. Usage: c8 remove profile --none",
				);
			}
			// Clear the session's active profile, like `c8 use profile --none`
			clearActiveProfile();
			getLogger().success("Session profile cleared");
			return { kind: "none" };
		}

		if (!name) {
			// No name provided — show interactive picker (c8ctl profiles only)
			const profiles = (await listProfilesService({}, {})).items.filter(
				(p) => p.source === "c8ctl",
			);
			if (profiles.length === 0) {
				throw new Error("No c8ctl profiles to remove");
			}

			const result = await select({
				message: "Which profile do you want to remove?",
				options: profiles.map((p) => ({
					label: p.name,
					description: p.baseUrl ? safeUrl(p.baseUrl) : "(no URL)",
					value: p.name,
				})),
			});

			if (result.cancelled) {
				return { kind: "none" };
			}
			if (!result.interactive) {
				throw new Error(
					"Profile name required. Usage: c8 remove profile <name>",
				);
			}
			name = result.value;

			// Confirm before removing (only when picked interactively)
			if (!ctx.yes) {
				const confirmResult = await confirm({
					message: `Remove profile '${name}'?`,
					defaultValue: false,
				});
				if (!confirmResult.value) {
					const logger = getLogger();
					logger.info("Cancelled");
					return { kind: "none" };
				}
			}
		}

		await removeProfile(name);
		return { kind: "none" };
	},
);

export const addProfileCommand = defineCommand(
	"add",
	"profile",
	async (_ctx, flags, args) => {
		await addProfile(args.name, {
			url: flags.baseUrl,
			clientId: flags.clientId,
			clientSecret: flags.clientSecret,
			audience: flags.audience,
			oauthUrl: flags.oAuthUrl,
			scope: flags.scope,
			tenantId: flags.defaultTenantId,
			username: flags.username,
			password: flags.password,
			envFile: flags["from-file"],
			fromEnv: flags["from-env"],
			headers: flags.header,
			exactBaseUrl: flags.exactBaseUrl,
		});
		return { kind: "none" };
	},
);

export const listProfileCommand = defineCommand(
	"list",
	"profile",
	async (ctx) => {
		await listProfiles({
			sortBy: ctx.sortBy,
			sortOrder: ctx.sortOrder,
			limit: ctx.limit,
			all: ctx.all,
			between: ctx.between,
			dateField: ctx.dateField,
		});
		return { kind: "none" };
	},
);
