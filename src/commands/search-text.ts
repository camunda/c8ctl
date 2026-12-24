/**
 * `c8ctl search <text>` / `c8ctl search --text=<text>`: the cross-resource
 * search (#1674). A known resource name or alias always selects the
 * resource's own `search` command (the dispatcher routes it there); any
 * other single positional is the search text.
 *
 * Output: text mode prints one table per resource with matches; `--json`
 * prints one object keyed by resource plus an `errors` list. Notices (more
 * results, failed or unavailable searches, "did you mean") go to stderr.
 */

import {
	C8CTL_ERROR_CODES,
	C8ctlError,
	type C8ctlErrorCode,
	type Logger,
} from "../core/index.ts";
import {
	clusterInputOf,
	defineCommand,
	getCommandDef,
	resolveAlias,
} from "../framework/index.ts";
import {
	type SearchTextResult,
	searchText,
	searchTextRequests,
	TEXT_SEARCH_RESOURCES,
	type TextSearchResource,
} from "../services/index.ts";
import {
	resolveSearchText,
	shellQuote,
	suggestResourceName,
	TEXT_SEARCH_DEFAULT_LIMIT,
} from "../utils/index.ts";

function isC8ctlErrorCode(code: string): code is C8ctlErrorCode {
	return Object.hasOwn(C8CTL_ERROR_CODES, code);
}

/** Heading of each resource's group in text output. */
const GROUP_TITLES: Record<TextSearchResource, string> = {
	processInstances: "Process instances",
	variables: "Variables",
	userTasks: "User tasks",
	incidents: "Incidents",
	jobs: "Jobs",
	processDefinitions: "Process definitions",
	elementInstances: "Element instances",
};

/** What each search matched on, for error notices. */
const FIELD_LABELS = {
	businessId: "business ID",
	key: "key",
	value: "value",
} as const;

function field(item: unknown, name: string): unknown {
	if (typeof item !== "object" || item === null) return undefined;
	const value = Reflect.get(item, name);
	return value === undefined || value === null ? "-" : value;
}

/** The table rows of one resource's matches. */
function rowsOf(
	resource: TextSearchResource,
	items: readonly unknown[],
): Record<string, unknown>[] {
	return items.map((item) => {
		const f = (name: string) => field(item, name);
		switch (resource) {
			case "processInstances":
				return {
					Key: f("processInstanceKey"),
					"Process ID": f("processDefinitionId"),
					"Business ID": f("businessId"),
					State: f("state"),
					"Start Date": f("startDate"),
				};
			case "variables":
				return {
					Name: f("name"),
					Value: f("value"),
					"Process Instance": f("processInstanceKey"),
					"Scope Key": f("scopeKey"),
				};
			case "userTasks":
				return {
					Key: f("userTaskKey"),
					Name: f("name"),
					State: f("state"),
					Assignee: f("assignee"),
					"Process Instance": f("processInstanceKey"),
				};
			case "incidents":
				return {
					Key: f("incidentKey"),
					Type: f("errorType"),
					State: f("state"),
					"Process Instance": f("processInstanceKey"),
					Message: f("errorMessage"),
				};
			case "jobs":
				return {
					Key: f("jobKey"),
					Type: f("type"),
					State: f("state"),
					"Process Instance": f("processInstanceKey"),
				};
			case "processDefinitions":
				return {
					Key: f("processDefinitionKey"),
					"Process ID": f("processDefinitionId"),
					Name: f("name"),
					Version: f("version"),
				};
			case "elementInstances":
				return {
					Key: f("elementInstanceKey"),
					"Element ID": f("elementId"),
					Type: f("type"),
					State: f("state"),
					"Process Instance": f("processInstanceKey"),
				};
		}
		return {};
	});
}

/**
 * The command that lists every match of a resource whose page was full.
 * Only the business ID and value searches can match more than one item.
 */
export function moreResultsCommand(
	resource: TextSearchResource,
	text: string,
): string | undefined {
	switch (resource) {
		case "processInstances":
			return `c8ctl list pi --all --businessId=${shellQuote(text)}`;
		case "variables":
			return `c8ctl search vars --value=${shellQuote(JSON.stringify(text))}`;
		default:
			return undefined;
	}
}

/** Every name and alias of a `search` resource, for "did you mean". */
function searchResourceNames(): string[] {
	const def = getCommandDef("search");
	const names = new Set<string>();
	for (const r of def?.resources ?? []) {
		names.add(r);
		names.add(resolveAlias(r));
	}
	return [...names];
}

function printNotices(
	logger: Logger,
	text: string,
	result: SearchTextResult,
	limit: number,
): void {
	for (const resource of result.more) {
		const command = moreResultsCommand(resource, text);
		logger.info(
			`More ${GROUP_TITLES[resource].toLowerCase()} match than the ${limit} shown${command ? `. List them all: ${command}` : ""}`,
			{ stream: "stderr" },
		);
	}
	for (const error of result.errors) {
		const what = `${GROUP_TITLES[error.resource]} by ${FIELD_LABELS[error.by]}`;
		if (error.code === "not-available") {
			logger.info(`${what}: not available. ${error.message}`, {
				stream: "stderr",
				essential: true,
			});
		} else {
			logger.warn(`${what}: search failed (${error.code}). ${error.message}`);
		}
	}
}

export const searchTextCommand = defineCommand(
	"search",
	"",
	async (ctx, flags) => {
		const { logger } = ctx;
		const read = resolveSearchText({
			positional: ctx.resource,
			extra: ctx.positionals,
			text: flags.text,
		});
		if ("error" in read) {
			throw new C8ctlError("invalid-input", read.error, { field: "text" });
		}
		const { text } = read;
		const limit = ctx.limit ?? TEXT_SEARCH_DEFAULT_LIMIT;

		const dr = ctx.dryRun({
			command: "search",
			profile: ctx.profile,
			requests: searchTextRequests({ text, limit }, ctx.tenantId),
		});
		if (dr) return dr;

		const result = await searchText(
			{ text, limit, ...clusterInputOf(ctx) },
			{},
		);

		const failed = result.errors.filter((e) => e.code !== "not-available");
		const groups = TEXT_SEARCH_RESOURCES.filter(
			(resource) => (result.results[resource]?.length ?? 0) > 0,
		);

		if (logger.mode === "json") {
			logger.json({ ...result.results, errors: result.errors });
		} else {
			for (const [index, resource] of groups.entries()) {
				const items = result.results[resource] ?? [];
				if (index > 0) logger.output("");
				const count = result.more.includes(resource)
					? `${items.length}+`
					: String(items.length);
				logger.output(`${GROUP_TITLES[resource]} (${count})`);
				logger.table(rowsOf(resource, items));
			}
		}

		printNotices(logger, text, result, limit);

		if (result.sent > 0 && failed.length === result.sent) {
			const [first] = failed;
			throw new C8ctlError(
				isC8ctlErrorCode(first.code) ? first.code : "unknown",
				`Every search for '${text}' failed: ${first.message}`,
			);
		}

		if (groups.length === 0) {
			const suggestion = ctx.resource
				? suggestResourceName(text, searchResourceNames())
				: undefined;
			logger.info(
				`Nothing matches '${text}'.${suggestion ? ` Did you mean 'c8ctl search ${suggestion}'?` : ""}`,
				{ stream: "stderr", essential: suggestion !== undefined },
			);
		}
		return { kind: "none" };
	},
);
