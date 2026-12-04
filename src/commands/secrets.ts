/**
 * Secret commands — CLI bindings of the secret services.
 */

import { defineServiceCommand } from "../framework/index.ts";
import { listSecrets, listSecretsRequest } from "../services/index.ts";

/**
 * List secret references
 */
export const listSecretsCommand = defineServiceCommand("list", "secret", {
	toInput: () => ({}),
	dryRun: { command: "list secrets", request: listSecretsRequest },
	service: listSecrets,
	render: ({ references }) => ({
		kind: "list",
		items: references.map((reference) => ({ Reference: reference })),
		emptyMessage: "No secrets found",
	}),
});
