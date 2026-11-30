/**
 * Hub Public API v2 (`/api/v2`) with the user's own login token, through the
 * generated SDK `@camunda8/hub-api`.
 *
 * The SDK runs with auth strategy NONE and a `fetch` that adds the user's
 * bearer token, so it never asks for client credentials.
 *
 * Hub accepts user tokens on `/api/v2` only once
 * https://github.com/camunda/camunda-hub/issues/31696 is done, controller by
 * controller (Info and Projects first). Until then it answers 401 (token not
 * accepted) or 403 (endpoint not migrated yet), and the errors say so.
 */

import {
	createHubClient,
	type HubClient,
	type ProjectResult,
	WorkspaceKey,
} from "@camunda8/hub-api";
import type { FetchFn } from "./auth.ts";
import { isRecord } from "./jwt.ts";

export const USER_TOKEN_ISSUE =
	"https://github.com/camunda/camunda-hub/issues/31696";

/** A fetch that adds `Authorization: Bearer <token>` to every request. */
export function bearerFetch(token: string, base: FetchFn = fetch): FetchFn {
	return (input, init) => {
		const headers = new Headers(
			init?.headers ?? (input instanceof Request ? input.headers : undefined),
		);
		headers.set("authorization", `Bearer ${token}`);
		return base(input, { ...init, headers });
	};
}

export function hubPublicClient(
	hubUrl: string,
	token: string,
	base: FetchFn = fetch,
): HubClient {
	return createHubClient({
		config: {
			CAMUNDA_HUB_ADDRESS: hubUrl,
			CAMUNDA_AUTH_STRATEGY: "NONE",
		},
		fetch: bearerFetch(token, base),
	});
}

/**
 * Turn an SDK error into a message for the user. 401 and 403 mean Hub has not
 * opened that endpoint to user tokens yet (or the user lacks access), not that
 * the login expired: the token is refreshed before every call.
 */
export function publicApiError(error: unknown, operation: string): Error {
	const status =
		isRecord(error) && typeof error.status === "number"
			? error.status
			: undefined;
	if (status === 401)
		return new Error(
			`Hub Public API rejected your login token for ${operation} (401). ` +
				`Hub does not accept user tokens on /api/v2 yet: ${USER_TOKEN_ISSUE}`,
		);
	if (status === 403)
		return new Error(
			`Hub Public API denied ${operation} (403): either this endpoint does ` +
				`not accept user tokens yet (${USER_TOKEN_ISSUE}) or your ` +
				"workspace role does not allow it.",
		);
	return error instanceof Error ? error : new Error(String(error));
}

export async function publicInfo(client: HubClient) {
	try {
		return await client.getInfo();
	} catch (error) {
		throw publicApiError(error, "getInfo");
	}
}

export const PAGE_SIZE = 100;

/** All projects the token may see, following the offset pagination. */
export async function publicProjects(client: HubClient, workspaceKey?: string) {
	const projects: ProjectResult[] = [];
	try {
		const pages = client.searchProjects.paginate({
			page: { limit: PAGE_SIZE },
			...(workspaceKey && {
				filter: { workspaceKey: WorkspaceKey.assumeExists(workspaceKey) },
			}),
		});
		for await (const project of pages.items()) projects.push(project);
	} catch (error) {
		throw publicApiError(error, "searchProjects");
	}
	return projects;
}
