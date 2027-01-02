/**
 * Names the user and the component of a target that uses a stored login
 * (`c8ctl auth login`), for the places where c8ctl shows a command's target.
 *
 * A target without a login gives nothing, and the login client is not loaded
 * for it. Only the identity is read, never a token, and no request is sent.
 * A login that cannot be read never fails the command that shows it.
 */

import { lstatSync } from "node:fs";
import {
	type ClusterConfig,
	c8ctl,
	DEFAULT_PROFILE,
	displayRequestUrl,
	gatewayRoot,
	getProfile,
	getProfileOrModeler,
	getUserDataDir,
	type Logger,
	profileToClusterConfig,
	resolveEnvBaseUrl,
	sanitizeTerminalText,
	type UserLogin,
	userLoginDir,
} from "../core/index.ts";
import { listAuthLogins } from "../services/index.ts";

/** A component and the stored login that requests to it use. */
export interface LoginTarget {
	baseUrl: string;
	userLogin: UserLogin;
}

/** The login target of a connection; `undefined` when it uses no login. */
export function loginTargetOf(
	config: Pick<ClusterConfig, "baseUrl" | "userLogin">,
): LoginTarget | undefined {
	return config.userLogin
		? { baseUrl: config.baseUrl, userLogin: config.userLogin }
		: undefined;
}

/**
 * The login target of the connection a command resolves for `--profile`.
 * It follows the order of `resolveClusterConfig`, which would repeat its
 * warnings here. A connection from CAMUNDA_* env vars uses no login.
 */
export function loginTargetForProfile(
	profileFlag?: string,
): LoginTarget | undefined {
	try {
		// Without any login, a command that reads no profiles still reads none.
		const dir = userLoginDir(getUserDataDir());
		if (!lstatSync(dir, { throwIfNoEntry: false })) return undefined;
		const name = profileFlag ?? c8ctl.activeProfile;
		if (!name && resolveEnvBaseUrl()) return undefined;
		const profile = name
			? getProfileOrModeler(name)
			: getProfile(DEFAULT_PROFILE);
		return profile && loginTargetOf(profileToClusterConfig(profile));
	} catch {
		// The command itself reports profiles that it needs and cannot read.
		return undefined;
	}
}

/** The users of these logins by key; a login that cannot be read is left out. */
async function usersOf(
	targets: readonly LoginTarget[],
): Promise<Map<string, string>> {
	const users = new Map<string, string>();
	for (const dataDir of new Set(targets.map((t) => t.userLogin.dataDir))) {
		try {
			const { logins } = await listAuthLogins({}, { dataDir });
			for (const { key, identity } of logins) {
				users.set(key, identity.username ?? identity.subject);
			}
		} catch {
			// The command itself reports a login that it cannot use.
		}
	}
	return users;
}

/**
 * `user 'demo' at https://camunda.example.com` for each target, in order;
 * `undefined` for one without a login.
 */
export async function describeLoginTargets(
	targets: readonly (LoginTarget | undefined)[],
): Promise<(string | undefined)[]> {
	const withLogin = targets.filter((t) => t !== undefined);
	if (withLogin.length === 0) return targets.map(() => undefined);
	const users = await usersOf(withLogin);
	return targets.map((target) => {
		if (!target) return undefined;
		const user = users.get(target.userLogin.key);
		const who = user === undefined ? "unknown user" : `user '${user}'`;
		const component = displayRequestUrl(gatewayRoot(target.baseUrl)).replace(
			/\/$/,
			"",
		);
		return sanitizeTerminalText(`${who} at ${component}`);
	});
}

/**
 * Print whose login a target uses, always on stderr: stdout stays as it is
 * without a login. Prints nothing for a target without one.
 */
export async function showLoginTarget(
	logger: Logger,
	target: LoginTarget | undefined,
): Promise<void> {
	const [login] = await describeLoginTargets([target]);
	if (login) logger.info(`Uses the login of ${login}`, { stream: "stderr" });
}
