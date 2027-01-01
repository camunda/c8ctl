/**
 * Resolve a service's `Target` into a cluster configuration and a
 * client, from the host's context only.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import { C8ctlError } from "./c8ctl-error.ts";
import {
	createClientFromConfig,
	invalidConnection,
	loadClusterSdk,
	profileSdkEnv,
} from "./client.ts";
import {
	type ClusterConfig,
	getProfileOrModeler,
	profileToClusterConfig,
} from "./config.ts";
import { type C8ctlContext, type Target, throwIfCancelled } from "./context.ts";

export interface ResolvedTarget {
	config: ClusterConfig;
	/** The profile's default tenant, if it has one. */
	defaultTenantId?: string;
}

export function resolveTarget(
	target: Exclude<Target, { client: CamundaClient }>,
	ctx: C8ctlContext,
): ResolvedTarget {
	if ("cluster" in target) {
		return { config: target.cluster };
	}

	const name = target.profile;
	if (name.trim() === "") {
		throw new C8ctlError("invalid-input", "Profile name must not be empty.", {
			field: "target.profile",
		});
	}
	const profile = getProfileOrModeler(name, ctx);
	if (!profile) {
		throw new C8ctlError("profile-not-found", `Profile '${name}' not found.`, {
			field: "target.profile",
			details: { profile: name },
		});
	}
	return {
		config: profileToClusterConfig(profile, ctx),
		defaultTenantId: profile.defaultTenantId,
	};
}

/**
 * A cluster client for the service's context. Without `ctx.env` it
 * ignores the host's `CAMUNDA_*` env and logs nothing unless
 * `ctx.sdkLogLevel` is set; with `ctx.env` and no level, the SDK reads
 * `CAMUNDA_SDK_LOG_LEVEL` from that env.
 */
export function createTargetClient(
	config: ClusterConfig,
	ctx: C8ctlContext,
): CamundaClient {
	try {
		return createClientFromConfig(config, {
			env: ctx.env ?? {},
			logLevel: ctx.sdkLogLevel ?? (ctx.env ? undefined : "silent"),
			fetch: ctx.fetch,
		});
	} catch (error) {
		throw invalidConnection(error);
	}
}

/** A connected target: the client to use and the profile's default tenant. */
export interface ConnectedTarget {
	client: CamundaClient;
	defaultTenantId?: string;
}

/**
 * Connect to a target: resolve it and build a client for the context.
 * Loads the SDK's client factory on first use, so a run (or a host) that
 * never connects never evaluates the SDK.
 */
export async function connect(
	target: Target,
	ctx: C8ctlContext,
): Promise<ConnectedTarget> {
	throwIfCancelled(ctx);
	if ("client" in target) {
		return { client: target.client };
	}
	const { config, defaultTenantId } = resolveTarget(target, ctx);
	await loadClusterSdk();
	throwIfCancelled(ctx);
	return {
		// A profile is self-contained: the host's CAMUNDA_* env must not mix
		// into it.
		client: createTargetClient(
			config,
			"profile" in target && ctx.env
				? { ...ctx, env: profileSdkEnv(ctx.env) }
				: ctx,
		),
		...(defaultTenantId === undefined ? {} : { defaultTenantId }),
	};
}
