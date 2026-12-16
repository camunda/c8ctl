/**
 * User task services: list, complete.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import { clientCall, connect, sendClientCall } from "../core/index.ts";
import {
	type SearchUserTasksInput,
	searchUserTasks,
	searchUserTasksRequest,
} from "./search.ts";

type UserTask = Awaited<ReturnType<CamundaClient["getUserTask"]>>;

/**
 * `list user-task` takes the same filters as `search user-task`, plus `all`.
 */
export interface ListUserTasksInput extends SearchUserTasksInput {
	/** Task state. Default: `CREATED`, unless `all` is set. */
	state?: string;
	/** Include tasks in every state (no default state filter). */
	all?: boolean;
}

/** By default, exclude COMPLETED tasks unless `all` is set. */
function withDefaultState(input: ListUserTasksInput): SearchUserTasksInput {
	const { all, ...rest } = input;
	return { ...rest, state: input.state || (all ? undefined : "CREATED") };
}

/** The search request `listUserTasks` sends. */
export function listUserTasksRequest(
	input: ListUserTasksInput,
	tenantId: string | undefined,
) {
	return searchUserTasksRequest(withDefaultState(input), tenantId);
}

export async function listUserTasks(
	input: ListUserTasksInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: UserTask[] }> {
	return searchUserTasks({ ...input, ...withDefaultState(input) }, ctx);
}

export interface CompleteUserTaskInput {
	userTaskKey: string;
	variables?: Record<string, unknown>;
}

/** The request `completeUserTask` sends. */
export function completeUserTaskRequest(input: CompleteUserTaskInput) {
	return clientCall("completeUserTask", {
		userTaskKey: input.userTaskKey,
		...(input.variables !== undefined && { variables: input.variables }),
	});
}

export async function completeUserTask(
	input: CompleteUserTaskInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ userTaskKey: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, completeUserTaskRequest(input), ctx);
	return { userTaskKey: input.userTaskKey };
}
