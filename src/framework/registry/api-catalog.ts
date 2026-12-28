/**
 * Flags and docs notes of the generated API namespaces (`cluster-api`, `hub`).
 */

import {
	ProcessDefinitionId,
	ProcessDefinitionKey,
	ProcessInstanceKey,
	TenantId,
	Username,
} from "../../core/index.ts";
import {
	type ApiCatalog,
	clusterApiCatalog,
	clusterApiQueryFlags,
	consoleApiCatalog,
	consoleSecretCommands,
	hubApiCatalog,
	positionalLabels,
} from "../../utils/index.ts";
import type { FlagDef } from "./common.ts";

/** Flags of `c8ctl cluster-api refresh` and `c8ctl hub refresh`. */
export const CATALOG_REFRESH_FLAGS: Record<string, FlagDef> = {
	spec: {
		type: "string",
		description:
			"refresh: build the catalog from this OpenAPI spec (file path or http(s) URL)",
		rejectEmpty: true,
	},
	reset: {
		type: "boolean",
		description: "refresh: drop the refreshed catalog and use the SDK's again",
	},
};

/** Spec sources only the Orchestration Cluster API has. */
export const CLUSTER_CATALOG_REFRESH_FLAGS: Record<string, FlagDef> = {
	...CATALOG_REFRESH_FLAGS,
	ref: {
		type: "string",
		description:
			"refresh: git ref of the spec repository (branch, tag or SHA; default main)",
		rejectEmpty: true,
	},
	repo: {
		type: "string",
		description:
			"refresh: spec repository (default https://github.com/camunda/camunda.git)",
		rejectEmpty: true,
	},
	"from-cluster": {
		type: "boolean",
		description:
			"refresh: use the Orchestration Cluster API spec the connected cluster serves (/v3/api-docs/Orchestration Cluster API)",
	},
};

/**
 * Branded SDK types of cluster-api body field flags, so a malformed value is
 * rejected up front like the same flag on a curated command.
 */
export const CLUSTER_BODY_FLAG_VALIDATORS: Readonly<
	Record<string, FlagDef["validate"]>
> = {
	processDefinitionKey: ProcessDefinitionKey.assumeExists,
	processDefinitionId: ProcessDefinitionId.assumeExists,
	processInstanceKey: ProcessInstanceKey.assumeExists,
	parentProcessInstanceKey: ProcessInstanceKey.assumeExists,
	username: Username.assumeExists,
	tenantId: TenantId.assumeExists,
};

/**
 * Flags of `c8ctl cluster-api`: `--body` plus every query parameter and
 * top-level body field of any generated operation. The handler rejects a flag the chosen operation does
 * not take.
 */
export function clusterApiFlags(): Record<string, FlagDef> {
	return {
		body: {
			type: "string",
			description:
				"Request body as JSON, or @<file> to read it from a file (operations with a body)",
			rejectEmpty: true,
		},
		file: {
			type: "string",
			multiple: true,
			description:
				"File to upload, repeatable (multipart operations: deployment create, document create, documents create)",
			rejectEmpty: true,
		},
		...Object.fromEntries(
			[...clusterApiCatalog.bodyFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Request body field of ${operations.join(", ")} (--body wins on conflict)`,
					// Not `rejectEmpty`: "" is a value of a string field; the
					// handler refuses it for a field of another type.
					keepEmpty: true,
					...(CLUSTER_BODY_FLAG_VALIDATORS[flag] && {
						validate: CLUSTER_BODY_FLAG_VALIDATORS[flag],
					}),
				},
			]),
		),
		...Object.fromEntries(
			[...clusterApiQueryFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Query parameter of ${operations.join(", ")}`,
					// A flag shared with a body field keeps "": the handler
					// refuses it for the query parameter of the chosen command.
					...(clusterApiCatalog.bodyFlags().has(flag)
						? { keepEmpty: true }
						: { rejectEmpty: true }),
					...(flag === "tenantId" && { validate: TenantId.assumeExists }),
				},
			]),
		),
		...CLUSTER_CATALOG_REFRESH_FLAGS,
	};
}
export const CLUSTER_API_FLAGS: Record<string, FlagDef> = clusterApiFlags();

/**
 * Flags of `c8ctl hub`: `--body` plus every query parameter and top-level
 * body field of any generated Hub operation. The handler rejects a flag the chosen operation does not take.
 */
export function hubApiFlags(): Record<string, FlagDef> {
	return {
		body: {
			type: "string",
			description:
				"Request body as JSON, or @<file> to read it from a file (operations with a body)",
			rejectEmpty: true,
		},
		...Object.fromEntries(
			[...hubApiCatalog.fileFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					multiple: true,
					description: `File to upload, repeatable (multipart operations: ${operations.join(", ")})`,
					rejectEmpty: true,
				},
			]),
		),
		...Object.fromEntries(
			[...hubApiCatalog.bodyFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Request body field of ${operations.join(", ")} (--body wins on conflict)`,
					// Not `rejectEmpty`: "" is a value of a string field; the
					// handler refuses it for a field of another type.
					keepEmpty: true,
				},
			]),
		),
		...Object.fromEntries(
			[...hubApiCatalog.queryFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Query parameter of ${operations.join(", ")}`,
					// A flag shared with a body field keeps "": the handler
					// refuses it for the query parameter of the chosen command.
					...(hubApiCatalog.bodyFlags().has(flag)
						? { keepEmpty: true }
						: { rejectEmpty: true }),
				},
			]),
		),
		...CATALOG_REFRESH_FLAGS,
	};
}
export const HUB_FLAGS: Record<string, FlagDef> = hubApiFlags();

export function replaceFlags(
	target: Record<string, FlagDef>,
	next: Record<string, FlagDef>,
): void {
	for (const key of Object.keys(target)) delete target[key];
	Object.assign(target, next);
}

/**
 * Flags of a generated API namespace: `--body` plus every query parameter
 * and file flag of its catalog (runtime extensions build theirs from this).
 */
export function apiCatalogFlags(catalog: ApiCatalog): Record<string, FlagDef> {
	return {
		body: {
			type: "string",
			description:
				"Request body as JSON, or @<file> to read it from a file (operations with a body)",
			rejectEmpty: true,
		},
		...Object.fromEntries(
			[...catalog.fileFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					multiple: true,
					description: `File to upload, repeatable (multipart operations: ${operations.join(", ")})`,
					rejectEmpty: true,
				},
			]),
		),
		...Object.fromEntries(
			[...catalog.bodyFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Request body field of ${operations.join(", ")} (--body wins on conflict)`,
					// Not `rejectEmpty`: "" is a value of a string field; the
					// handler refuses it for a field of another type.
					keepEmpty: true,
				},
			]),
		),
		...Object.fromEntries(
			[...catalog.queryFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Query parameter of ${operations.join(", ")}`,
					// A flag shared with a body field keeps "": the handler
					// refuses it for the query parameter of the chosen command.
					...(catalog.bodyFlags().has(flag)
						? { keepEmpty: true }
						: { rejectEmpty: true }),
				},
			]),
		),
	};
}

/** The generated commands of a catalog as Markdown table rows for the docs page. */
export function apiDocsTable(catalog: ApiCatalog): string[] {
	return [
		"| Command | Operation | Summary |",
		"|---------|-----------|---------|",
		...catalog
			.commands()
			.map(
				(c) =>
					`| \`c8ctl ${catalog.namespace} ${[...c.command, ...positionalLabels(c)].join(" ")}\` | \`${c.operationId}\` | ${c.summary.replace(/[\\|]/g, "\\$&")} |`,
			),
		"",
	];
}

/**
 * Flags of `c8ctl console`: `--body` plus every query parameter and
 * top-level body field of any generated Console operation.
 */
export const CONSOLE_FLAGS: Record<string, FlagDef> = {
	...apiCatalogFlags(consoleApiCatalog),
	"secret-file": {
		type: "string",
		description: `New file (mode 0600) that receives the one-time secret of ${consoleSecretCommands().join(", ")}; required there, never overwritten`,
		rejectEmpty: true,
	},
};

/** The generated console commands as a Markdown table for the docs page. */
export function consoleDocsNotes(): string[] {
	return [
		"Each command is generated from the `@camunda8/console-api` SDK's operation catalogue and spec metadata: path parameters are positionals, query parameters are flags, and `--body` takes the request body as JSON (or `@file`). Responses print as JSON. `--dry-run` previews the request (it needs no credentials). The preview does not validate the input: the live call checks the request body against the Console API schema first and may reject a request the preview showed.",
		"",
		`Operations whose response carries a one-time secret (${consoleSecretCommands().join(", ")}) require \`--secret-file <path>\`: c8ctl creates the file before it sends the request (it refuses an existing file or a symlink, and sends nothing then), writes the secret to it with mode 0600, and prints the response with the secret redacted and the file named in \`secretFile\`. The secret is never printed. If the request fails the file is removed; if the secret cannot be written, c8ctl says so and exits non-zero: rotate the secret again, or for a create, delete the created client and create a replacement. Ctrl+C, SIGTERM and SIGHUP wait for the request to finish; SIGKILL and power loss cannot be handled and can lose the secret. On Windows the mode does not apply and the file's permissions come from its directory. \`--dry-run\` needs no \`--secret-file\`.`,
		"",
		"Console is configured by environment variables only; there is no profile section for it. Set `CAMUNDA_CONSOLE_CLIENT_ID` and `CAMUNDA_CONSOLE_CLIENT_SECRET` to a Console API client (Console > Organization > Administration API). The token audience is `api.cloud.camunda.io` (`CAMUNDA_CONSOLE_OAUTH_AUDIENCE` overrides it) and the token endpoint is `https://login.cloud.camunda.io/oauth/token` (`CAMUNDA_CONSOLE_OAUTH_URL` or `CAMUNDA_OAUTH_URL`). `CAMUNDA_CONSOLE_BASE_URL` overrides the Console API address (default `https://api.cloud.camunda.io`). A 401 means Console did not accept the credentials; a 403 means the API client lacks the scope.",
		"",
		"**Generated commands:**",
		"",
		...apiDocsTable(consoleApiCatalog),
	];
}

/** The generated hub commands as a Markdown table for the docs page. */
export function hubDocsNotes(): string[] {
	return [
		"Each command is generated from the `@camunda8/hub-api` SDK's spec metadata: path parameters are positionals, query parameters are flags, and `--body` takes the request body as JSON (or `@file`). A multipart operation takes its files from flags named after its parts: `catalog-assets ingest` takes repeatable `--readme` and `--template` (one file each, paired by the README frontmatter). Responses print as JSON. `--dry-run` previews the request.",
		"",
		"Hub is configured by the Hub SDK's environment variables: `CAMUNDA_HUB_ADDRESS` (the Hub address; `/api/v2` is appended unless `CAMUNDA_HUB_ADDRESS_EXACT=true`), and an organization API client. Export the block Console emits (Organization management > API), or prefix the command with it: `CAMUNDA_CONSOLE_CLIENT_ID`, `CAMUNDA_CONSOLE_CLIENT_SECRET`, `CAMUNDA_OAUTH_URL` and `CAMUNDA_CONSOLE_OAUTH_AUDIENCE`. The Hub SDK uses that Console set in preference to `CAMUNDA_CLIENT_ID` / `CAMUNDA_CLIENT_SECRET` (with `CAMUNDA_HUB_TOKEN_AUDIENCE`), which it falls back to when no Console set is configured (Self-Managed, existing setups). Cluster commands read only `CAMUNDA_CLIENT_*`, so one shell holds both clients. Setting only one of the Console pair is a configuration error. `CAMUNDA_CONSOLE_BASE_URL` is the Console API, not Hub: SaaS Hub is `https://hub.camunda.io`. `--verbose` names the credential set used. A 401 means Hub did not accept the credentials (on SaaS, a cluster API client does not work for Hub); a 403 means the API client lacks access.",
		"",
		"**Generated commands:**",
		"",
		...apiDocsTable(hubApiCatalog.sdk()),
	];
}

/** The generated cluster-api commands as a Markdown table for the docs page. */
export function clusterApiDocsNotes(): string[] {
	return [
		"Each command is generated from the SDK's spec metadata: path parameters are positionals, query parameters are flags, `--body` takes the request body as JSON (or `@file`), `--file` uploads a file to a multipart operation (repeatable). JSON responses print as JSON; XML or text responses (such as `process-definition-xml get`) print raw, and binary responses (such as `document get`) are written as bytes to stdout, so redirect them to a file. The client's default tenant is filled in where the API takes one. `--dry-run` previews the request.",
		"",
		"**Generated commands:**",
		"",
		...apiDocsTable(clusterApiCatalog.sdk()),
	];
}
