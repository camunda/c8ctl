/**
 * Client services: create a cluster client a host keeps and reuses.
 */

import {
	type CamundaClient,
	createCamundaClient,
} from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, Target } from "../core/index.ts";
import { connect, registerClusterSdk } from "../core/index.ts";

// Core creates clients without importing the SDK (#1651); every service
// reaches the cluster through this module, so register its factory here.
registerClusterSdk(createCamundaClient);

export interface CreateClusterClientInput {
	target: Exclude<Target, { client: CamundaClient }>;
}

export interface ClusterClient {
	client: CamundaClient;
	/** The profile's default tenant, if it has one. */
	defaultTenantId?: string;
}

/**
 * Create a cluster client for `target`. A host that calls services
 * repeatedly (e.g. polling) keeps the client and passes it as
 * `target: { client }`: calls through one client share its OAuth token,
 * while a service called with a profile or a cluster configuration
 * creates a client, and requests a token, every time.
 *
 * The client keeps `ctx.fetch`, `ctx.env` and `ctx.sdkLogLevel`; the
 * `ctx` of a later service call does not change them. A `{ client }`
 * target has no default tenant: pass `tenantId` to the services, for
 * example `defaultTenantId`. Create a new client when the target's
 * settings change.
 *
 * @throws {C8ctlError} `profile-not-found` or `invalid-input` for
 *   `target.profile`; `invalid-connection` for an incomplete
 *   configuration.
 */
export async function createClusterClient(
	input: CreateClusterClientInput,
	ctx: C8ctlContext = {},
): Promise<ClusterClient> {
	return connect(input.target, ctx);
}
