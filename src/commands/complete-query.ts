/**
 * `c8ctl complete --line '…'` / `--tokens a,b` without a resource (#1194):
 * what can come next at the end of a partial command line, from the same
 * data as the shell completion scripts. (`complete ut|job <key>` completes
 * a user task or job; this query mode is selected when no resource is given.)
 */

import {
	completeLine,
	completeTokens,
	defineCommand,
} from "../framework/index.ts";

export const completeQueryCommand = defineCommand(
	"complete",
	"",
	async (ctx, flags) => {
		const line = typeof flags.line === "string" ? flags.line : undefined;
		const tokens = typeof flags.tokens === "string" ? flags.tokens : undefined;
		const result =
			line !== undefined
				? completeLine(line)
				: completeTokens(
						(tokens ?? "").split(",").filter((t) => t.length > 0),
						"",
					);
		if (ctx.logger.mode === "json") {
			return { kind: "get", data: result };
		}
		return {
			kind: "raw",
			content: result.candidates
				.map((c) => (c.description ? `${c.value}\t${c.description}` : c.value))
				.join("\n"),
		};
	},
);
