/**
 * Search commands — CLI bindings of the search services. Each command
 * describes its criteria, runs the service, and prints a table with the
 * result count.
 */

import { isRecord, type Logger, sortTableData } from "../core/index.ts";
import { clusterInputOf, defineCommand } from "../framework/index.ts";
import {
	searchElementInstances,
	searchElementInstancesRequest,
	searchMessageSubscriptions,
	searchMessageSubscriptionsRequest,
	searchVariables,
	searchVariablesRequest,
	searchWaitStates,
	searchWaitStatesRequest,
} from "../services/index.ts";
import {
	API_DEFAULT_PAGE_SIZE,
	hasUnescapedWildcard,
	logNoResults,
	logResultCount,
	matchesCaseInsensitive,
	matchesCaseSensitive,
	renderWaitStateDetails,
	toStringFilter,
	wildcardToRegex,
} from "../utils/index.ts";

export {
	API_DEFAULT_PAGE_SIZE,
	hasUnescapedWildcard,
	logNoResults,
	logResultCount,
	matchesCaseInsensitive,
	matchesCaseSensitive,
	toStringFilter,
	wildcardToRegex,
};

/**
 * Build a human-readable description of a filter criterion.
 *
 * @param fieldLabel - Human-readable name of the field being searched
 * @param value - The filter value
 * @param isCaseInsensitive - Whether this is a case-insensitive search
 * @returns A formatted string describing the criterion
 */
function formatCriterion(
	fieldLabel: string,
	value: string | number | boolean,
	isCaseInsensitive: boolean = false,
): string {
	if (typeof value === "boolean") {
		return `'${fieldLabel}' = ${value}`;
	}

	if (typeof value === "number") {
		return `'${fieldLabel}' = ${value}`;
	}

	const hasWildcard = hasUnescapedWildcard(value);
	const prefix = isCaseInsensitive ? "(case-insensitive) " : "";

	if (hasWildcard) {
		return `${prefix}'${fieldLabel}' matching "${value}"`;
	} else {
		return `${prefix}'${fieldLabel}' = "${value}"`;
	}
}

/**
 * Log search criteria for better developer experience.
 * Uses the Logger so output respects the current text/JSON mode.
 *
 * @param logger - Logger instance to use
 * @param resourceName - Human-readable name of the resource type being searched
 * @param criteria - Array of criterion strings describing the filters
 */
function logSearchCriteria(
	logger: Logger,
	resourceName: string,
	criteria: string[],
): void {
	if (criteria.length === 0) {
		logger.info(`Searching ${resourceName} (no filters)`);
	} else if (criteria.length === 1) {
		logger.info(`Searching ${resourceName} where ${criteria[0]}`);
	} else {
		logger.info(`Searching ${resourceName} where ${criteria.join(" AND ")}`);
	}
}

/**
 * Search variables
 */
export const searchVariablesCommand = defineCommand(
	"search",
	"variable",
	async (ctx, flags, _args) => {
		const { logger } = ctx;

		// Build search criteria description for user feedback
		const criteria: string[] = [];
		if (flags.name) {
			criteria.push(formatCriterion("name", flags.name));
		}
		if (flags.value) {
			criteria.push(formatCriterion("value", flags.value));
		}
		if (flags.processInstanceKey) {
			criteria.push(
				formatCriterion("Process Instance Key", flags.processInstanceKey),
			);
		}
		if (flags.scopeKey) {
			criteria.push(formatCriterion("Scope Key", flags.scopeKey));
		}
		if (flags.iname) {
			criteria.push(formatCriterion("name", flags.iname, true));
		}
		if (flags.ivalue) {
			criteria.push(formatCriterion("value", flags.ivalue, true));
		}
		if (flags.fullValue) {
			criteria.push(formatCriterion("fullValue", true));
		}

		const input = {
			name: flags.name,
			value: flags.value,
			processInstanceKey: flags.processInstanceKey,
			scopeKey: flags.scopeKey,
			iname: flags.iname,
			ivalue: flags.ivalue,
			fullValue: flags.fullValue,
			between: ctx.between,
			dateField: ctx.dateField,
			limit: ctx.limit,
		};

		const dr = ctx.dryRun({
			command: "search variables",
			profile: ctx.profile,
			...searchVariablesRequest(input, ctx.tenantId),
		});
		if (dr) return dr;

		logSearchCriteria(logger, "Variables", criteria);

		const result = await searchVariables(
			{ ...input, ...clusterInputOf(ctx) },
			{},
		);

		if (result.items && result.items.length > 0) {
			let tableData = result.items.map((variable) => {
				const row: Record<string, unknown> = {
					Name: variable.name,
					Value: variable.value || "",
					"Process Instance": variable.processInstanceKey,
					"Scope Key": variable.scopeKey,
					"Tenant ID": variable.tenantId,
				};

				if (variable.isTruncated) {
					row.Truncated = "✓";
				}

				return row;
			});
			tableData = sortTableData(tableData, ctx.sortBy, logger, ctx.sortOrder);
			logger.table(tableData);
			logResultCount(
				logger,
				result.items.length,
				"variable(s)",
				criteria.length > 0,
			);

			if (!flags.fullValue && result.items.some((v) => v.isTruncated)) {
				logger.info(
					"Some values are truncated. Use --fullValue to see full values.",
				);
			}
		} else {
			logNoResults(logger, "variables", criteria.length > 0);
		}
	},
);

/**
 * Search wait states (element instances currently waiting for an external event).
 * API: POST /v2/element-instances/wait-states/search
 *
 * Uses the SDK client method `searchElementInstanceWaitStates`, exposed since
 * `@camunda8/orchestration-cluster-api` v10.
 */
export const searchWaitStatesCommand = defineCommand(
	"search",
	"wait-state",
	async (ctx, flags, _args) => {
		const { logger } = ctx;

		const criteria: string[] = [];
		if (flags.processInstanceKey) {
			criteria.push(
				formatCriterion("Process Instance Key", flags.processInstanceKey),
			);
		}
		if (flags.rootProcessInstanceKey) {
			criteria.push(
				formatCriterion(
					"Root Process Instance Key",
					flags.rootProcessInstanceKey,
				),
			);
		}
		if (flags.elementInstanceKey) {
			criteria.push(
				formatCriterion("Element Instance Key", flags.elementInstanceKey),
			);
		}
		if (flags.elementId) {
			criteria.push(formatCriterion("Element ID", flags.elementId));
		}
		if (flags.elementType) {
			criteria.push(formatCriterion("Element Type", flags.elementType));
		}
		if (flags.waitStateType) {
			criteria.push(formatCriterion("Wait State Type", flags.waitStateType));
		}

		const input = {
			processInstanceKey: flags.processInstanceKey,
			rootProcessInstanceKey: flags.rootProcessInstanceKey,
			elementInstanceKey: flags.elementInstanceKey,
			elementId: flags.elementId,
			elementType: flags.elementType,
			waitStateType: flags.waitStateType,
			limit: ctx.limit,
		};

		const dr = ctx.dryRun({
			command: "search wait-state",
			profile: ctx.profile,
			...searchWaitStatesRequest(input),
		});
		if (dr) return dr;

		logSearchCriteria(logger, "Wait States", criteria);

		const { items: allItems } = await searchWaitStates(
			{ ...input, ...clusterInputOf(ctx) },
			{},
		);

		if (allItems.length > 0) {
			let tableData = allItems.map((ws) => ({
				"Element Instance Key": ws.elementInstanceKey,
				"Process Instance Key": ws.processInstanceKey,
				"Root PI Key": ws.rootProcessInstanceKey ?? "-",
				"Element ID": ws.elementId,
				"Element Type": ws.elementType,
				"Wait State":
					isRecord(ws.details) && typeof ws.details.waitStateType === "string"
						? ws.details.waitStateType
						: "-",
				Details: renderWaitStateDetails(ws.details),
			}));
			tableData = sortTableData(tableData, ctx.sortBy, logger, ctx.sortOrder);
			logger.table(tableData);
			logResultCount(
				logger,
				allItems.length,
				"wait state(s)",
				criteria.length > 0,
			);
		} else {
			logNoResults(logger, "wait states", criteria.length > 0);
		}
	},
);

/**
 * Search element instances.
 * API: POST /v2/element-instances/search
 */
export const searchElementInstancesCommand = defineCommand(
	"search",
	"element-instance",
	async (ctx, flags, _args) => {
		const { logger } = ctx;

		const criteria: string[] = [];
		if (flags.processInstanceKey) {
			criteria.push(
				formatCriterion("Process Instance Key", flags.processInstanceKey),
			);
		}
		if (flags.processDefinitionKey) {
			criteria.push(
				formatCriterion("Process Definition Key", flags.processDefinitionKey),
			);
		}
		if (flags.elementId) {
			criteria.push(formatCriterion("Element ID", flags.elementId));
		}
		if (flags.elementType) {
			criteria.push(formatCriterion("Element Type", flags.elementType));
		}
		if (flags.state) {
			criteria.push(formatCriterion("state", flags.state));
		}

		const input = {
			processInstanceKey: flags.processInstanceKey,
			processDefinitionKey: flags.processDefinitionKey,
			elementId: flags.elementId,
			elementType: flags.elementType,
			state: flags.state,
			limit: ctx.limit,
		};

		const dr = ctx.dryRun({
			command: "search element-instance",
			profile: ctx.profile,
			...searchElementInstancesRequest(input, ctx.tenantId),
		});
		if (dr) return dr;

		logSearchCriteria(logger, "Element Instances", criteria);

		const { items } = await searchElementInstances(
			{ ...input, ...clusterInputOf(ctx) },
			{},
		);

		if (items.length > 0) {
			let tableData = items.map((ei) => ({
				Key: ei.elementInstanceKey,
				"Element ID": ei.elementId,
				Type: ei.type,
				State: ei.state,
				Incident: ei.hasIncident ? "✓" : "",
				Started: ei.startDate || "-",
				"Process Instance": ei.processInstanceKey,
				"Tenant ID": ei.tenantId,
			}));
			tableData = sortTableData(tableData, ctx.sortBy, logger, ctx.sortOrder);
			logger.table(tableData);
			logResultCount(
				logger,
				items.length,
				"element instance(s)",
				criteria.length > 0,
			);
		} else {
			logNoResults(logger, "element instances", criteria.length > 0);
		}
	},
);

/**
 * Search message subscriptions.
 * API: POST /v2/message-subscriptions/search
 */
export const searchMessageSubscriptionsCommand = defineCommand(
	"search",
	"message-subscription",
	async (ctx, flags, _args) => {
		const { logger } = ctx;

		const criteria: string[] = [];
		if (flags.processInstanceKey) {
			criteria.push(
				formatCriterion("Process Instance Key", flags.processInstanceKey),
			);
		}
		if (flags.messageName) {
			criteria.push(formatCriterion("Message Name", flags.messageName));
		}
		if (flags.correlationKey) {
			criteria.push(formatCriterion("Correlation Key", flags.correlationKey));
		}
		if (flags.state) {
			criteria.push(formatCriterion("state", flags.state));
		}
		if (ctx.between) {
			const field = ctx.dateField ?? "lastUpdatedDate";
			criteria.push(`'${field}' between "${ctx.between}"`);
		}

		const input = {
			processInstanceKey: flags.processInstanceKey,
			messageName: flags.messageName,
			correlationKey: flags.correlationKey,
			state: flags.state,
			between: ctx.between,
			dateField: ctx.dateField,
			limit: ctx.limit,
		};

		const dr = ctx.dryRun({
			command: "search message-subscription",
			profile: ctx.profile,
			...searchMessageSubscriptionsRequest(input, ctx.tenantId),
		});
		if (dr) return dr;

		logSearchCriteria(logger, "Message Subscriptions", criteria);

		const { items } = await searchMessageSubscriptions(
			{ ...input, ...clusterInputOf(ctx) },
			{},
		);

		if (items.length > 0) {
			let tableData = items.map((sub) => ({
				Key: sub.messageSubscriptionKey,
				Message: sub.messageName,
				"Correlation Key": sub.correlationKey ?? "-",
				State: sub.messageSubscriptionState,
				"Element ID": sub.elementId,
				"Process Instance": sub.processInstanceKey,
				"Tenant ID": sub.tenantId,
			}));
			tableData = sortTableData(tableData, ctx.sortBy, logger, ctx.sortOrder);
			logger.table(tableData);
			logResultCount(
				logger,
				items.length,
				"message subscription(s)",
				criteria.length > 0,
			);
		} else {
			logNoResults(logger, "message subscriptions", criteria.length > 0);
		}
	},
);
