/**
 * `c8ctl catalog` (#1194): every command as one catalog. JSON is the
 * agent form (`c8ctl catalog --json`); text lists one line per command.
 */

import {
	buildCatalog,
	catalogNamespaceNames,
	catalogText,
	defineCommand,
} from "../framework/index.ts";

export const catalogCommand = defineCommand(
	"catalog",
	"",
	async (ctx, flags) => {
		const namespace =
			typeof flags.namespace === "string" ? flags.namespace : undefined;
		const resource =
			typeof flags.resource === "string" ? flags.resource : undefined;
		if (namespace !== undefined) {
			const names = catalogNamespaceNames();
			if (!names.includes(namespace)) {
				throw new Error(
					`Unknown namespace '${namespace}'. Use one of: ${names.join(", ")}`,
				);
			}
		}
		const catalog = buildCatalog({
			namespace,
			resource,
			operator: flags.operator === true,
		});
		if (ctx.logger.mode === "json") {
			return { kind: "get", data: catalog };
		}
		return { kind: "raw", content: catalogText(catalog) };
	},
);
