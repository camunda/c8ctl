/**
 * A Camunda component and its identity provider on one loopback server, for
 * tests of the user login: the discovery document, the OpenID configuration,
 * an authorization endpoint that approves at once, and the token and
 * revocation endpoints.
 */

import { createServer } from "node:http";
import { listenOnLoopback } from "./http-server.ts";

export interface FakeIdp {
	/** The component URL and, for this server, also the issuer. */
	url: string;
	/** `host:port` of `url`. */
	host: string;
	/** The refresh tokens that were revoked. */
	revoked: string[];
	/** The ids of the login clients the component advertises. */
	clientIds: string[];
	/** The issuer the component advertises; default: `url`. */
	advertisedIssuer?: string;
	/** Requests to any other path, as the cluster behind the login got them. */
	requests: { path: string; authorization?: string }[];
	/** The path of every request, also those to the identity provider. */
	paths: string[];
	/** `Authorization` values the cluster answers with 401. */
	rejected: Set<string>;
	/** Whether the token endpoint refuses refresh tokens (`invalid_grant`). */
	refuseRefresh: boolean;
	/** Lifetime of the access tokens, in seconds. */
	tokenLifetime: number;
	/** Follow a login URL as a browser would, to the callback page. */
	browse: (loginUrl: string) => Promise<void>;
	close: () => Promise<void>;
}

const base64url = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");

export async function startFakeIdp(): Promise<FakeIdp> {
	let issued = 0;
	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", idp.url);
		idp.paths.push(url.pathname);
		let body = "";
		for await (const chunk of req) body += chunk;
		const json = (value: unknown) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(value));
		};
		if (url.pathname.endsWith("/.well-known/camunda-auth")) {
			json({
				version: 1,
				clients: idp.clientIds.map((id) => ({
					id,
					issuer: idp.advertisedIssuer ?? idp.url,
					client_id: `oauth-${id}`,
				})),
			});
		} else if (url.pathname === "/.well-known/openid-configuration") {
			json({
				issuer: idp.url,
				authorization_endpoint: `${idp.url}/authorize`,
				token_endpoint: `${idp.url}/token`,
				revocation_endpoint: `${idp.url}/revoke`,
				code_challenge_methods_supported: ["S256"],
			});
		} else if (url.pathname === "/authorize") {
			const callback = new URL(url.searchParams.get("redirect_uri") ?? "");
			callback.searchParams.set("code", "code");
			callback.searchParams.set("state", url.searchParams.get("state") ?? "");
			res.writeHead(302, { location: callback.href });
			res.end();
		} else if (
			url.pathname === "/token" &&
			idp.refuseRefresh &&
			new URLSearchParams(body).get("grant_type") === "refresh_token"
		) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "invalid_grant" }));
		} else if (url.pathname === "/token") {
			issued++;
			const claims = {
				iss: idp.url,
				aud: "camunda",
				sub: "user-1",
				preferred_username: "demo",
				jti: issued,
				exp: Math.floor(Date.now() / 1000) + idp.tokenLifetime,
			};
			json({
				access_token: `${base64url({ alg: "none" })}.${base64url(claims)}.sig`,
				refresh_token: `refresh-${issued}`,
				token_type: "Bearer",
				expires_in: idp.tokenLifetime,
			});
		} else if (url.pathname === "/revoke") {
			idp.revoked.push(new URLSearchParams(body).get("token") ?? "");
			res.writeHead(200);
			res.end();
		} else {
			const { authorization } = req.headers;
			idp.requests.push({ path: url.pathname, authorization });
			if (authorization !== undefined && idp.rejected.has(authorization)) {
				res.writeHead(401, { "content-type": "application/json" });
				res.end(JSON.stringify({ status: 401, title: "Unauthorized" }));
			} else if (url.pathname.endsWith("/topology")) {
				json({
					brokers: [],
					clusterSize: 1,
					partitionsCount: 1,
					replicationFactor: 1,
					gatewayVersion: "8.9.0",
					lastCompletedChangeId: "1",
				});
			} else if (url.pathname.endsWith("/deployments")) {
				json({
					deploymentKey: "1",
					tenantId: "<default>",
					deployments: [
						{
							processDefinition: {
								processDefinitionId: "simple",
								processDefinitionVersion: 1,
								resourceName: "simple.bpmn",
								tenantId: "<default>",
								processDefinitionKey: "2",
							},
						},
					],
				});
			} else if (url.pathname.endsWith("/search")) {
				json({
					items: [],
					page: { totalItems: 0, hasMoreTotalItems: false },
				});
			} else if (url.pathname.endsWith("/expression/evaluation")) {
				json({ expression: "=1", result: 1, warnings: [] });
			} else {
				res.writeHead(404);
				res.end();
			}
		}
	});
	const host = `127.0.0.1:${await listenOnLoopback(server)}`;
	const idp: FakeIdp = {
		url: `http://${host}`,
		host,
		revoked: [],
		clientIds: ["c8ctl"],
		requests: [],
		paths: [],
		rejected: new Set(),
		refuseRefresh: false,
		tokenLifetime: 3600,
		browse: async (loginUrl) => {
			await (await fetch(loginUrl)).text();
		},
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
	return idp;
}
