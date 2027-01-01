/**
 * Job services: list, activate, complete, fail, update.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	brandInput,
	C8ctlError,
	clientCall,
	connect,
	sendClientCall,
	TenantId,
} from "../core/index.ts";
import { stateOrDefault } from "../utils/index.ts";
import { callOperation } from "./operations.ts";
import {
	type SearchJobsInput,
	searchJobs,
	searchJobsRequest,
} from "./search.ts";

type Job = Awaited<ReturnType<CamundaClient["searchJobs"]>>["items"][number];

function invalid(field: string, message: string): C8ctlError {
	return new C8ctlError("invalid-input", message, { field });
}

// ─── list ────────────────────────────────────────────────────────────────────

/**
 * `list jobs` takes the same filters as `search jobs`: state, type
 * (wildcards), process instance and definition keys, case-insensitive
 * type, and a date range. It has a default state.
 */
export interface ListJobsInput extends Omit<SearchJobsInput, "state"> {
	/** Job state. Default: {@link DEFAULT_JOB_STATES}; `any` removes the state filter. */
	state?: string;
}

/**
 * The states `listJobs` keeps when the input names none. A job with updated
 * retries or an expired activation is still open: workers can pick it up.
 */
export const DEFAULT_JOB_STATES = [
	"CREATED",
	"FAILED",
	"RETRIES_UPDATED",
	"TIMED_OUT",
] as const;

function withDefaultState(input: ListJobsInput): SearchJobsInput {
	return { ...input, state: stateOrDefault(input.state, DEFAULT_JOB_STATES) };
}

/** The search request `listJobs` sends. */
export function listJobsRequest(
	input: ListJobsInput,
	tenantId: string | undefined,
) {
	return searchJobsRequest(withDefaultState(input), tenantId);
}

export async function listJobs(
	input: ListJobsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Job[] }> {
	return searchJobs({ ...input, ...withDefaultState(input) }, ctx);
}

// ─── activate ────────────────────────────────────────────────────────────────

export interface ActivateJobsInput {
	/** Job type. */
	type: string;
	/** Default: 10. */
	maxJobsToActivate?: number;
	/** Lock timeout in milliseconds. Default: 60000. */
	timeout?: number;
	/** Worker name. Default: `c8ctl`. */
	worker?: string;
	/** Variables to fetch. Must not be empty: an empty list fetches all. */
	fetchVariable?: string[];
}

/** The request `activateJobs` sends. */
export function activateJobsRequest(
	input: ActivateJobsInput,
	tenantId: string | undefined,
) {
	// Per the REST spec an *empty* list means "return all visible
	// variables", which defeats the point, so reject it rather than
	// silently fetching all.
	if (input.fetchVariable !== undefined && input.fetchVariable.length === 0) {
		throw invalid(
			"fetchVariable",
			"--fetchVariable was given no valid variable names",
		);
	}
	const maxJobsToActivate = input.maxJobsToActivate ?? 10;
	const timeout = input.timeout ?? 60000;
	if (Number.isNaN(maxJobsToActivate) || maxJobsToActivate < 1) {
		throw invalid(
			"maxJobsToActivate",
			"--maxJobsToActivate must be a positive integer",
		);
	}
	if (Number.isNaN(timeout) || timeout < 1) {
		throw invalid(
			"timeout",
			"--timeout must be a positive integer (milliseconds)",
		);
	}
	const fetchVariable = input.fetchVariable;
	return clientCall("activateJobs", {
		type: input.type,
		...(tenantId !== undefined && {
			tenantIds: [brandInput("tenantId", tenantId, TenantId.assumeExists)],
		}),
		maxJobsToActivate,
		timeout,
		worker: input.worker || "c8ctl",
		...(fetchVariable && { fetchVariable }),
	});
}

export async function activateJobs(
	input: ActivateJobsInput & ClusterInput,
	ctx: C8ctlContext = {},
) {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const tenantId = input.tenantId ?? defaultTenantId;
	return sendClientCall(client, activateJobsRequest(input, tenantId), ctx);
}

// ─── complete ────────────────────────────────────────────────────────────────

export interface CompleteJobInput {
	jobKey: string;
	variables?: Record<string, unknown>;
}

/** Alias of the generated `completeJob` operation (`callOperation`). */
export async function completeJob(
	input: CompleteJobInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ jobKey: string }> {
	await callOperation(
		{
			...input,
			operation: "completeJob",
			input: {
				jobKey: input.jobKey,
				...(input.variables !== undefined && { variables: input.variables }),
			},
		},
		ctx,
	);
	return { jobKey: input.jobKey };
}

// ─── fail ────────────────────────────────────────────────────────────────────

export interface FailJobInput {
	jobKey: string;
	/** Retries left. Default: 0. */
	retries?: number;
	/** Default: `Job failed via c8ctl`. */
	errorMessage?: string;
}

/** Alias of the generated `failJob` operation (`callOperation`). */
export async function failJob(
	input: FailJobInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ jobKey: string }> {
	const retries = input.retries ?? 0;
	if (Number.isNaN(retries) || retries < 0) {
		throw invalid("retries", "--retries must be a non-negative integer");
	}

	await callOperation(
		{
			...input,
			operation: "failJob",
			input: {
				jobKey: input.jobKey,
				retries,
				errorMessage: input.errorMessage || "Job failed via c8ctl",
			},
		},
		ctx,
	);
	return { jobKey: input.jobKey };
}

// ─── update ──────────────────────────────────────────────────────────────────

export interface UpdateJobInput {
	jobKey: string;
	retries?: number;
	/** Lock timeout in milliseconds. */
	timeout?: number;
	operationReference?: number;
}

/** The request `updateJob` sends. */
export function updateJobRequest(input: UpdateJobInput) {
	const { retries, timeout, operationReference } = input;
	if (retries !== undefined && (Number.isNaN(retries) || retries < 0)) {
		throw invalid("retries", "--retries must be a non-negative integer");
	}
	if (timeout !== undefined && (Number.isNaN(timeout) || timeout < 1)) {
		throw invalid(
			"timeout",
			"--timeout must be a positive integer (milliseconds)",
		);
	}
	if (retries === undefined && timeout === undefined) {
		throw invalid(
			"retries",
			"At least one of --retries or --timeout must be provided",
		);
	}
	if (
		operationReference !== undefined &&
		(Number.isNaN(operationReference) || operationReference < 0)
	) {
		throw invalid(
			"operationReference",
			"--operationReference must be a non-negative integer",
		);
	}

	const changeset: { retries?: number; timeout?: number } = {};
	if (retries !== undefined) changeset.retries = retries;
	if (timeout !== undefined) changeset.timeout = timeout;
	return clientCall("updateJob", {
		jobKey: input.jobKey,
		changeset,
		...(operationReference !== undefined && { operationReference }),
	});
}

export async function updateJob(
	input: UpdateJobInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ jobKey: string }> {
	const { client } = await connect(input.target, ctx);
	await sendClientCall(client, updateJobRequest(input), ctx);
	return { jobKey: input.jobKey };
}
