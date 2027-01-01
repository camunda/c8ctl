/**
 * User logins (`c8ctl auth login`) as a credential of cluster requests.
 *
 * A profile with a stored login authenticates with the user's token and with
 * nothing else: when the login cannot give a token, the request fails and is
 * never sent with the profile's machine credentials. `core` only finds out
 * whether a login is stored. The tokens come from `services/auth.ts`, which
 * registers itself here because `core` may not import `services`.
 */

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { C8ctlError } from "./c8ctl-error.ts";
import type { FetchFn } from "./context.ts";

/** The stored login a connection authenticates with. Holds no secret. */
export interface UserLogin {
	/** The key of the login: the id of its profile. */
	key: string;
	/** The c8ctl data directory the login is stored in. */
	dataDir: string;
	/** The profile's name, for messages. */
	profile: string;
}

export interface UserTokenRequest {
	login: UserLogin;
	/** The URL of the request that sends the token. */
	targetUrl: string;
	/** Refresh even a token that is still valid, e.g. after a 401. */
	forceRefresh?: boolean;
	/** Used for the refresh request. */
	fetch?: FetchFn;
	/** Stops the wait for the token. A refresh that was already sent still
	 *  ends, because the identity provider may have replaced the refresh token. */
	signal?: AbortSignal;
}

/** Returns an access token, or fails with a `C8ctlError`. */
export type UserTokenSource = (request: UserTokenRequest) => Promise<string>;

let tokenSource: UserTokenSource | undefined;

export function registerUserTokenSource(source: UserTokenSource): void {
	tokenSource = source;
}

/** The directory of the login files. */
export function userLoginDir(dataDir: string): string {
	return resolve(join(dataDir, "auth"));
}

/**
 * Whether a login is stored for `key`, without loading the login client: it
 * keeps each login in a file named after the SHA-256 of its key. A file that
 * exists but cannot be used counts, so the request fails instead of silently
 * using other credentials. Logging out removes the file.
 */
export function hasStoredLogin(key: string, dataDir: string): boolean {
	const hash = createHash("sha256").update(key, "utf8").digest("hex");
	try {
		return (
			statSync(join(userLoginDir(dataDir), `${hash}.json`), {
				throwIfNoEntry: false,
			}) !== undefined
		);
	} catch {
		return true;
	}
}

/** The `Authorization` header of a login for a request to `targetUrl`. */
export async function userLoginAuthorization(
	request: UserTokenRequest,
): Promise<string> {
	if (!tokenSource) {
		throw new C8ctlError(
			"login-required",
			`The login of profile '${request.login.profile}' cannot be used: no token source is registered.`,
		);
	}
	return `Bearer ${await tokenSource(request)}`;
}
