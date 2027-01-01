/**
 * User task commands — CLI bindings of the user task services.
 */

import { defineServiceCommand } from "../framework/index.ts";
import {
	DEFAULT_USER_TASK_STATE,
	listUserTasks,
	listUserTasksRequest,
} from "../services/index.ts";
import { defaultStateCriteria } from "../utils/index.ts";

/**
 * List user tasks
 */
export const listUserTasksCommand = defineServiceCommand("list", "user-task", {
	toInput: (flags, _args, scope) => ({
		state: flags.state,
		assignee: flags.assignee,
		processInstanceKey: flags.processInstanceKey,
		processDefinitionKey: flags.processDefinitionKey,
		elementId: flags.elementId,
		iassignee: flags.iassignee,
		between: scope.between,
		dateField: scope.dateField,
		limit: scope.limit,
	}),
	dryRun: { command: "list user-tasks", request: listUserTasksRequest },
	service: listUserTasks,
	defaultCriteria: ({ state }) =>
		defaultStateCriteria("User Tasks", state, DEFAULT_USER_TASK_STATE),
	render: ({ items }) => ({
		kind: "list",
		items: items.map((task) => ({
			Key: task.userTaskKey,
			Name: task.name || task.elementId,
			State: task.state,
			Assignee: task.assignee || "(unassigned)",
			Created: task.creationDate || "-",
			"Process Instance": task.processInstanceKey,
			"Tenant ID": task.tenantId,
		})),
		emptyMessage: "No user tasks found",
	}),
});
