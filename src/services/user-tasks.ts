/**
 * User task services: list, complete.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import { stateOrDefault } from "../utils/index.ts";
import { callOperation } from "./operations.ts";
import {
	type SearchUserTasksInput,
	searchUserTasks,
	searchUserTasksRequest,
} from "./search.ts";

type UserTask = Awaited<ReturnType<CamundaClient["getUserTask"]>>;

/**
 * `list user-task` takes the same filters as `search user-task`, with a
 * default state.
 */
export interface ListUserTasksInput extends SearchUserTasksInput {
	/** Task state. Default: `CREATED`; `any` removes the state filter. */
	state?: string;
}

/** The state `listUserTasks` keeps when the input names none. */
export const DEFAULT_USER_TASK_STATE = "CREATED";

/** By default, only CREATED tasks; `any` removes the state filter. */
function withDefaultState(input: ListUserTasksInput): SearchUserTasksInput {
	return {
		...input,
		state: stateOrDefault(input.state, DEFAULT_USER_TASK_STATE),
	};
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

/** Alias of the generated `completeUserTask` operation (`callOperation`). */
export async function completeUserTask(
	input: CompleteUserTaskInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ userTaskKey: string }> {
	await callOperation(
		{
			...input,
			operation: "completeUserTask",
			input: {
				userTaskKey: input.userTaskKey,
				...(input.variables !== undefined && { variables: input.variables }),
			},
		},
		ctx,
	);
	return { userTaskKey: input.userTaskKey };
}
