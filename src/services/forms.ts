/**
 * Form services: the form of a user task, the start form of a process
 * definition.
 */

import type { FormResult } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	brandInput,
	callCluster,
	clientCall,
	connect,
	invokeClientCall,
	isRecord,
	ProcessDefinitionKey,
	UserTaskKey,
	withAbort,
} from "../core/index.ts";

const CONSISTENCY = { waitUpToMs: 0 };

/** HTTP status of an SDK error (SDK errors expose statusCode or status). */
function statusOf(error: unknown): number | undefined {
	if (isRecord(error)) {
		if (typeof error.statusCode === "number") return error.statusCode;
		if (typeof error.status === "number") return error.status;
	}
	return undefined;
}

/** The SDK types "no form" as `void`; anything else is the form. */
function isForm(value: unknown): value is FormResult {
	return value !== null && value !== undefined;
}

/** The form, or `null` when there is none (the API answers 204). */
async function formOrNull(
	request: () => Promise<unknown>,
): Promise<FormResult | null> {
	try {
		const form = await request();
		return isForm(form) ? form : null;
	} catch (error) {
		if (statusOf(error) === 204) return null;
		throw error;
	}
}

export interface UserTaskFormInput {
	userTaskKey: string;
}

export function getUserTaskFormRequest(input: UserTaskFormInput) {
	return clientCall(
		"getUserTaskForm",
		{
			userTaskKey: brandInput(
				"userTaskKey",
				input.userTaskKey,
				UserTaskKey.assumeExists,
			),
		},
		CONSISTENCY,
	);
}

/** The form of a user task; `null` if it has none. */
export async function getUserTaskForm(
	input: UserTaskFormInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<FormResult | null> {
	const { client } = await connect(input.target, ctx);
	const request = getUserTaskFormRequest(input);
	return callCluster(
		(signal) =>
			formOrNull(() =>
				withAbort(() => invokeClientCall(client, request), signal),
			),
		ctx,
	);
}

export interface ProcessDefinitionFormInput {
	processDefinitionKey: string;
}

export function getProcessDefinitionFormRequest(
	input: ProcessDefinitionFormInput,
) {
	return clientCall(
		"getStartProcessForm",
		{
			processDefinitionKey: brandInput(
				"processDefinitionKey",
				input.processDefinitionKey,
				ProcessDefinitionKey.assumeExists,
			),
		},
		CONSISTENCY,
	);
}

/** The start form of a process definition; `null` if it has none. */
export async function getProcessDefinitionForm(
	input: ProcessDefinitionFormInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<FormResult | null> {
	const { client } = await connect(input.target, ctx);
	const request = getProcessDefinitionFormRequest(input);
	return callCluster(
		(signal) =>
			formOrNull(() =>
				withAbort(() => invokeClientCall(client, request), signal),
			),
		ctx,
	);
}
