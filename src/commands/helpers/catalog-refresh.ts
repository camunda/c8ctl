/**
 * `c8ctl cluster-api refresh` and `c8ctl hub refresh`: rebuild a generated
 * API namespace's catalogue from a newer spec (or drop it with `--reset`).
 * The CLI side of the `catalogs` service: flags in, messages out.
 */

import { C8ctlError } from "../../core/index.ts";
import {
	type CommandContext,
	type CommandResult,
	clusterInputOf,
} from "../../framework/index.ts";
import {
	type ApiCatalogStatus,
	refreshApiCatalog,
	resetApiCatalog,
} from "../../services/index.ts";
import {
	describeCatalogOrigin,
	type RefreshableNamespace,
} from "../../utils/index.ts";

function str(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function invalid(message: string, field: string): C8ctlError {
	return new C8ctlError("invalid-input", message, { field });
}

/**
 * Run `fn` with `console.log`/`console.info` sent to stderr: the schema
 * bundler reports progress on stdout, which must stay clean for `--json`.
 */
async function withConsoleOnStderr<T>(
	verbose: boolean,
	fn: () => Promise<T>,
): Promise<T> {
	const { log, info, warn } = console;
	const toStderr = (...args: unknown[]) => {
		if (verbose) process.stderr.write(`${args.map(String).join(" ")}\n`);
	};
	console.log = toStderr;
	console.info = toStderr;
	console.warn = toStderr;
	try {
		return await fn();
	} finally {
		console.log = log;
		console.info = info;
		console.warn = warn;
	}
}

function summaryLines(status: ApiCatalogStatus): string[] {
	const added = status.addedOperations ?? [];
	const removed = status.removedOperations ?? [];
	return [
		...(added.length > 0
			? [
					`${added.length} operation(s) not in the installed SDK: ${added.join(", ")}`,
				]
			: []),
		...(removed.length > 0
			? [
					`${removed.length} SDK operation(s) not in the refreshed spec${removed.length <= 10 ? `: ${removed.join(", ")}` : " (see --json)"}`,
				]
			: []),
	];
}

/** Handle `c8ctl <namespace> refresh [flags]`. */
export async function runCatalogRefresh(
	namespace: RefreshableNamespace,
	ctx: CommandContext,
	flags: Readonly<Record<string, unknown>>,
): Promise<CommandResult> {
	const ref = str(flags.ref);
	const repo = str(flags.repo);
	const spec = str(flags.spec);
	const fromCluster = flags["from-cluster"] === true;
	const reset = flags.reset === true;
	if (reset && (ref || repo || spec || fromCluster)) {
		throw invalid("--reset takes no spec source.", "reset");
	}
	if (namespace === "hub" && !reset && spec === undefined) {
		throw invalid(
			"The Hub spec has no public repository: pass --spec <file|url>.",
			"spec",
		);
	}
	if (ctx.isDryRun) {
		return {
			kind: "dryRun",
			info: {
				dryRun: true,
				command: `${namespace} refresh`,
				action: reset ? "reset" : "refresh",
				...(!reset && {
					source: spec
						? { kind: "spec", location: spec }
						: fromCluster
							? { kind: "cluster" }
							: { kind: "ref", ref: ref ?? "main", ...(repo && { repo }) },
				}),
			},
		};
	}
	if (reset) {
		const { removed } = resetApiCatalog({ namespace }, {});
		return {
			kind: "success",
			message: removed
				? `Dropped the refreshed ${namespace} catalog; the SDK catalog is in use again`
				: `No refreshed ${namespace} catalog; the SDK catalog is in use`,
		};
	}
	const result = await withConsoleOnStderr(ctx.verbose, () =>
		refreshApiCatalog(
			{
				namespace,
				...(ref !== undefined && { ref }),
				...(repo !== undefined && { repo }),
				...(spec !== undefined && { spec }),
				...(fromCluster && {
					fromCluster: { target: clusterInputOf(ctx).target },
				}),
			},
			{},
		),
	);
	if (ctx.logger.mode === "json") return { kind: "get", data: result };
	const origin = describeCatalogOrigin({
		kind: "refreshed",
		manifest: result.manifest,
	});
	if (result.sameAsSdk) {
		return {
			kind: "success",
			message: `The spec is the one the installed SDK was built from; the SDK ${namespace} catalog stays in use (${result.manifest.operationCount} operations)`,
		};
	}
	for (const line of summaryLines(result)) ctx.logger.info(line);
	return {
		kind: "success",
		message: `${namespace} catalog ${origin}: ${result.manifest.operationCount} operations`,
	};
}
