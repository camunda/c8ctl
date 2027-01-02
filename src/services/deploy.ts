/**
 * Deploy services: resolve what a deploy sends, and deploy it.
 *
 * Shared by the CLI (`deploy`, `watch`) and embedders. Typed results,
 * `C8ctlError`s, cancellation through `ctx.signal`, and no output of
 * their own (see `C8ctlContext`).
 */

import { createHash } from "node:crypto";
import { extname } from "node:path";
import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import {
	type C8ctlContext,
	C8ctlError,
	cancelledError,
	classifyClusterError,
	clusterErrorCode,
	connect,
	emit,
	isRecord,
	isUserLoginFailure,
	outcomeUnknownOf,
	problemOf,
	redactError,
	redactProblem,
	redactText,
	type Target,
	TenantId,
	throwIfCancelled,
	tokenFetchFailureOf,
	withAbort,
} from "../core/index.ts";
import {
	collectResourcesForPaths,
	DEPLOYABLE_EXTENSIONS,
	type DeployPathPlan,
	extractDefinitionId,
	findDuplicateDefinitionIds,
	getMultipartFilenameKey,
	meetsMinExtensionVersion,
	type Notify,
	planDeployPaths,
	type ResourceFile,
	type ResourceRef,
	rejectSelectionFlagsForDescriptor,
	selectResourcesForPaths,
} from "../utils/index.ts";

/** A file a deploy sends. */
export interface DeployFile {
	path: string;
	name: string;
	/** The building block or Camunda project the file belongs to. */
	group?: { kind: "building-block" | "project"; root: string };
}

export interface ResolveDeploymentInput {
	/** Files and directories. A directory inside a Camunda project expands
	 *  to the project root. Default: none (an error). */
	paths: string[];
	/** Extensions a directory scan collects. Default: `.bpmn`, `.dmn`, `.form`, `.rpa`. */
	extensions?: string[];
	/** Collect every file of a directory scan, regardless of extension. */
	force?: boolean;
}

export interface ResolveDeploymentResult {
	files: DeployFile[];
	/** Files a directory scan skipped because of their extension. */
	skipped: { files: string[]; extensions: string[] };
	/** The input paths after project-root expansion. */
	resolvedPaths: string[];
	/** Project roots whose files `deployResources` selects. */
	descriptorRoots: string[];
}

export interface DeployInput extends ResolveDeploymentInput {
	target: Target;
	/** Default: the profile's default tenant, else `<default>`. */
	tenantId?: string;
}

/** The cluster's answer to a deployment, as the SDK returns it. */
export type DeploymentResponse = Awaited<
	ReturnType<CamundaClient["createDeployment"]>
>;

export interface DeployResult {
	deployment: DeploymentResponse;
	/** The local file of each deployed resource, by the resource's key
	 *  (`processDefinitionKey`, `decisionDefinitionKey`,
	 *  `decisionRequirementsKey`, `formKey`, `resourceKey`). */
	files: Record<string, DeployFile>;
	/** Files sent that no resource in the response matches. */
	unmatchedFiles: DeployFile[];
	skipped: { files: string[]; extensions: string[] };
	resolvedPaths: string[];
}

/**
 * Options a host uses when it ran parts of the flow itself, e.g. the CLI
 * resolved the plan and checked the server version before prompting.
 */
export interface DeployHostOptions {
	/** A plan resolved earlier, so descriptors are not read again. */
	plan?: DeployPathPlan[];
	/** Skips the server version check. */
	serverSupportsExtensions?: boolean;
	/** Directory whose `.c8ignore` applies instead of the one derived
	 *  from the paths (see `selectResourcesForPaths`). */
	ignoreBaseDir?: string;
}

function notifier(ctx: C8ctlContext): Notify {
	return (message) => emit(ctx, { type: "notice", message });
}

function toDeployFile(resource: ResourceRef): DeployFile {
	const group = resource.groupPath
		? {
				kind: resource.isBuildingBlock
					? ("building-block" as const)
					: ("project" as const),
				root: resource.groupPath,
			}
		: undefined;
	return {
		path: resource.path,
		name: resource.name,
		...(group && (resource.isBuildingBlock || resource.isProcessApplication)
			? { group }
			: {}),
	};
}

/**
 * Resolve which files a deploy of `paths` sends, without contacting a
 * cluster and without reading the files. Default scans use the given
 * extensions as-is (no server version check). The file system is read
 * asynchronously; `ctx.signal` cancels the walk between directories.
 */
export async function resolveDeployment(
	input: ResolveDeploymentInput,
	ctx: C8ctlContext = {},
): Promise<ResolveDeploymentResult> {
	throwIfCancelled(ctx);
	const notify = notifier(ctx);
	const plan = planDeployPaths(input.paths, { notify });
	rejectFlagsForDescriptors(plan, input);
	const collected = await selectResourcesForPaths(
		input.paths,
		input.force,
		input.extensions ?? DEPLOYABLE_EXTENSIONS,
		true,
		plan,
		notify,
		ctx.signal,
	);
	throwIfCancelled(ctx);
	return {
		files: collected.resources.map(toDeployFile),
		skipped: {
			files: collected.skippedFiles,
			extensions: [...collected.skippedExtensions].sort(),
		},
		resolvedPaths: collected.effectivePaths,
		descriptorRoots: collected.descriptorRoots,
	};
}

function rejectFlagsForDescriptors(
	plan: DeployPathPlan[],
	input: ResolveDeploymentInput,
): void {
	rejectSelectionFlagsForDescriptor({
		descriptorRoots: plan
			.filter((entry) => entry.kind === "descriptor")
			.map((entry) => entry.path),
		extensions: input.extensions?.join(","),
		force: input.force,
	});
}

/**
 * Whether the cluster supports deploying extended file extensions (8.10+).
 * `false` on any error, so unsupported resource types are not sent to
 * older clusters. Only a user login that gives no token is thrown.
 */
export async function checkServerSupportsExtensions(
	client: CamundaClient,
	warn: (message: string) => void,
	signal?: AbortSignal,
): Promise<boolean> {
	try {
		const topology = await withAbort(() => client.getTopology(), signal);
		const version = String(topology.gatewayVersion ?? "");
		const result = meetsMinExtensionVersion(version);
		if (result === null) {
			warn(
				`Could not parse server version "${version}" — assuming extended extensions are NOT supported.`,
			);
			return false;
		}
		return result;
	} catch (error) {
		if (signal?.aborted) throw cancelledError(signal.reason);
		// The user's login gave no token: nothing was sent, and the deployment
		// would fail the same way.
		const classified = classifyClusterError(error);
		if (isUserLoginFailure(classified)) throw classified;
		warn(
			"Could not reach the server to check its version (topology call failed).",
		);
		warn(
			"This can happen with OAuth/SaaS clusters before the first token is fetched, " +
				"or if the server is not yet ready. Assuming extended extensions are NOT supported.",
		);
		return false;
	}
}

/**
 * Whether the target cluster supports deploying extended file extensions
 * (8.10+). `false` on any error; the reason is a `warning` event.
 *
 * @throws {C8ctlError} `cancelled`; target resolution errors
 *   (`profile-not-found`, `invalid-connection`); the error of a user login
 *   that gives no token (`details.userLogin`), e.g. `login-required`.
 */
export async function serverSupportsExtensions(
	input: { target: Target },
	ctx: C8ctlContext = {},
): Promise<boolean> {
	const { client } = await connect(input.target, ctx);
	return checkServerSupportsExtensions(
		client,
		(message) => emit(ctx, { type: "warning", message }),
		ctx.signal,
	);
}

/**
 * Deploy the files that `paths` resolve to.
 *
 * @throws {C8ctlError} `invalid-input`, `invalid-config`, `empty-selection`,
 *   `read-error`, `no-deployable-files`, `duplicate-definition-ids`,
 *   `duplicate-resource-names`, `profile-not-found` before any request;
 *   `connection-failed`, `unauthorized`, `forbidden`, `payload-too-large`,
 *   `deployment-rejected`, `unknown` for the request;
 *   the error of a user login that gives no token (`details.userLogin`),
 *   e.g. `login-required` or `host-not-allowed`;
 *   `incomplete-deployment` when the response does not cover every file
 *   sent; `cancelled`.
 */
export async function deploy(
	input: DeployInput,
	ctx: C8ctlContext = {},
	hostOptions: DeployHostOptions = {},
): Promise<DeployResult> {
	throwIfCancelled(ctx);
	const notify = notifier(ctx);
	const warn = (message: string) => emit(ctx, { type: "warning", message });

	const { client, defaultTenantId } = await connect(input.target, ctx);
	const tenantId = input.tenantId ?? defaultTenantId ?? "<default>";

	let plan = hostOptions.plan;
	if (!plan) {
		plan = planDeployPaths(input.paths, { notify });
		rejectFlagsForDescriptors(plan, input);
	}

	// Only a default directory scan consults the extension allow-list, so
	// `deployResources`-only deploys skip the <8.10 check.
	const skipVersionCheck =
		!!input.force ||
		(plan.some((entry) => entry.kind === "descriptor") &&
			!plan.some((entry) => entry.kind === "scan"));
	let serverSupportsExtensions = hostOptions.serverSupportsExtensions;
	if (serverSupportsExtensions === undefined) {
		emit(ctx, { type: "progress", phase: "check-server" });
		serverSupportsExtensions = skipVersionCheck
			? true
			: await checkServerSupportsExtensions(client, warn, ctx.signal);
		if (!serverSupportsExtensions && input.extensions) {
			warn(
				`Warning: server does not support extended extensions (requires 8.10+). ` +
					`Falling back to default extensions (${DEPLOYABLE_EXTENSIONS.join(", ")}). ` +
					`Use --force to deploy all files regardless.`,
			);
		}
	}
	throwIfCancelled(ctx);

	const extensions = serverSupportsExtensions
		? (input.extensions ?? DEPLOYABLE_EXTENSIONS)
		: DEPLOYABLE_EXTENSIONS;

	emit(ctx, { type: "progress", phase: "resolve" });
	const collected = await collectResourcesForPaths(
		input.paths,
		input.force,
		extensions,
		serverSupportsExtensions,
		plan,
		notify,
		ctx.signal,
		hostOptions.ignoreBaseDir,
	);
	const resources = sortForDeployment(collected.resources);
	const skipped = {
		files: collected.skippedFiles,
		extensions: [...collected.skippedExtensions].sort(),
	};
	emit(ctx, {
		type: "progress",
		phase: "resolved",
		total: resources.length,
		data: { skipped },
	});

	const duplicates = findDuplicateDefinitionIds(resources);
	if (duplicates.size > 0) {
		throw new C8ctlError(
			"duplicate-definition-ids",
			"Cannot deploy: Multiple files with the same process/decision ID in one deployment",
			{ details: { duplicates: Object.fromEntries(duplicates) } },
		);
	}

	emit(ctx, {
		type: "progress",
		phase: "deploy",
		total: resources.length,
		// SHA-256 of the exact buffers sent, so a host (e.g. `watch`) can
		// tell what was deployed even if a file changes while deploying.
		data: {
			submitted: resources.map((r) => ({
				path: r.path,
				sha256: createHash("sha256").update(r.content).digest("hex"),
			})),
		},
	});
	// Checked after the event: a host may abort from the progress callback,
	// and a request that has not started cannot be cancelled cleanly.
	throwIfCancelled(ctx);

	const pendingDeploy = client.createDeployment({
		tenantId: TenantId.assumeExists(tenantId),
		resources: resources.map(
			(r) =>
				new File([new Uint8Array(r.content)], r.name, {
					type: mimeTypeOf(r.name),
				}),
		),
	});

	const onAbort = (): void => {
		pendingDeploy.cancel();
	};
	ctx.signal?.addEventListener("abort", onAbort, { once: true });

	let response: Awaited<typeof pendingDeploy>;
	try {
		response = await pendingDeploy;
	} catch (error) {
		if (ctx.signal?.aborted) {
			throw cancelledError(ctx.signal.reason);
		}
		throw classifyDeploymentError(error, resources, collected.effectivePaths);
	} finally {
		ctx.signal?.removeEventListener("abort", onAbort);
	}

	checkDeploymentResponse(response, resources);

	return {
		deployment: response,
		...matchDeployedFiles(response, resources),
		skipped,
		resolvedPaths: collected.effectivePaths,
	};
}

function mimeTypeOf(name: string): string {
	const ext = name.split(".").pop()?.toLowerCase();
	if (ext === "bpmn" || ext === "dmn") return "application/xml";
	if (ext === "form") return "application/json";
	return "application/octet-stream";
}

/**
 * Building blocks first, then project resources, then standalone files;
 * each group by group root, then by path.
 */
function sortForDeployment(resources: ResourceFile[]): ResourceFile[] {
	return [...resources].sort((a, b) => {
		if (a.isBuildingBlock !== b.isBuildingBlock) {
			return a.isBuildingBlock ? -1 : 1;
		}
		if (
			!a.isBuildingBlock &&
			a.isProcessApplication !== b.isProcessApplication
		) {
			return a.isProcessApplication ? -1 : 1;
		}
		if (
			(a.isBuildingBlock || a.isProcessApplication) &&
			a.groupPath &&
			b.groupPath
		) {
			const groupCompare = a.groupPath.localeCompare(b.groupPath);
			if (groupCompare !== 0) return groupCompare;
		}
		return a.path.localeCompare(b.path);
	});
}

/**
 * The cluster reports one result per file sent. A shorter or incomplete
 * response means not every file was deployed as sent.
 */
function checkDeploymentResponse(
	response: DeploymentResponse,
	resources: ResourceFile[],
): void {
	if (response.deployments.length < resources.length) {
		throw new C8ctlError(
			"incomplete-deployment",
			`Deployment response count mismatch: the cluster reported ${response.deployments.length} deployed resource(s) for ${resources.length} submitted file(s). Verify the cluster state before retrying.`,
		);
	}

	const deployedFilenames = new Set(
		[
			...response.processes.map((process) => process.resourceName),
			...response.decisionRequirements.map(
				(decisionRequirements) => decisionRequirements.resourceName,
			),
			...response.forms.map((form) => form.resourceName),
			...response.resources.map((resource) => resource.resourceName),
		].filter(
			(name): name is string => typeof name === "string" && name.length > 0,
		),
	);
	const missingResources = resources.filter(
		(resource) =>
			!deployedFilenames.has(getMultipartFilenameKey(resource.name)),
	);
	if (missingResources.length > 0) {
		throw new C8ctlError(
			"incomplete-deployment",
			`Deployment response is missing metadata for submitted file(s): ${missingResources.map((resource) => resource.path).join(", ")}. Verify the cluster state before retrying.`,
		);
	}
}

function matchDeployedFiles(
	response: DeploymentResponse,
	resources: ResourceFile[],
): Pick<DeployResult, "files" | "unmatchedFiles"> {
	const byDefinitionId = new Map<string, ResourceFile>();
	const byFormId = new Map<string, ResourceFile>();
	// Keyed by the name the cluster reports (the multipart filename).
	// Duplicate filenames are rejected during collection.
	const byName = new Map<string, ResourceFile[]>();

	for (const r of resources) {
		const multipartFilename = getMultipartFilenameKey(r.name);
		byName.set(multipartFilename, [
			...(byName.get(multipartFilename) ?? []),
			r,
		]);
		const ext = extname(r.path);
		if (ext === ".bpmn" || ext === ".dmn") {
			const id = extractDefinitionId(r.content, ext);
			if (id) byDefinitionId.set(id, r);
		} else if (ext === ".form") {
			byFormId.set(formIdOf(r), r);
		}
	}
	const takeByName = (name: string | undefined | null) =>
		name ? byName.get(name)?.shift() : undefined;

	const files: Record<string, DeployFile> = {};
	const matched = new Set<ResourceFile>();
	const match = (
		key: { toString(): string } | undefined | null,
		resource: ResourceFile | undefined,
	): void => {
		if (!resource) return;
		matched.add(resource);
		if (key) files[key.toString()] = toDeployFile(resource);
	};

	for (const p of response.processes) {
		match(p.processDefinitionKey, byDefinitionId.get(p.processDefinitionId));
	}
	for (const d of response.decisions) {
		match(
			d.decisionDefinitionKey,
			byDefinitionId.get(d.decisionDefinitionId || ""),
		);
	}
	for (const drd of response.decisionRequirements) {
		match(drd.decisionRequirementsKey, takeByName(drd.resourceName));
	}
	for (const form of response.forms) {
		match(form.formKey, byFormId.get(form.formId || ""));
	}
	// Generic resources, returned by 8.10+.
	for (const res of response.resources) {
		match(res.resourceKey, takeByName(res.resourceName));
	}

	return {
		files,
		unmatchedFiles: resources.filter((r) => !matched.has(r)).map(toDeployFile),
	};
}

/** A form's ID from its JSON, else its file name without extension. */
function formIdOf(resource: ResourceFile): string {
	try {
		const parsed: unknown = JSON.parse(resource.content.toString("utf-8"));
		if (isRecord(parsed) && typeof parsed.id === "string") {
			return parsed.id;
		}
	} catch {
		// Not valid JSON — use the file name.
	}
	return resource.name.replace(/\.form$/, "");
}

/**
 * Map a failed deployment request to a `C8ctlError`. The original error
 * stays the `cause`; `details.attempted` lists the files sent.
 */
function classifyDeploymentError(
	error: unknown,
	resources: ResourceFile[],
	resolvedPaths: string[],
): C8ctlError {
	// The deployment never reached the cluster: report the token error as is.
	if (!outcomeUnknownOf(error) && tokenFetchFailureOf(error))
		return classifyClusterError(error);
	// A base URL with userinfo or one fetch cannot parse: the cluster error
	// mapping reports it without the URL (it carries the password).
	const generic = classifyClusterError(error);
	if (generic.code === "invalid-connection") return generic;
	// The user's login gave no token: keep its code and its advice.
	if (isUserLoginFailure(generic)) return generic;
	const raw = isRecord(error) ? error : {};
	const rawProblem = problemOf(error);
	const problem = rawProblem ? redactProblem(rawProblem) : undefined;
	const status = problem?.status;
	const title = problem?.title;
	const code = clusterErrorCode(error, "deployment-rejected");

	const rawMessage =
		status === 413
			? "Payload too large (HTTP 413)"
			: (title ??
				(error instanceof Error && error.message ? error.message : undefined) ??
				(typeof raw.message === "string" ? raw.message : undefined) ??
				"Deployment request failed");
	const message = redactText(rawMessage);

	return new C8ctlError(code, message, {
		// An allow-listed, redacted copy: never the original error.
		cause: redactError(error),
		...(problem ? { problem } : {}),
		details: {
			attempted: resources.map((r) => ({
				path: r.path,
				name: r.name,
				bytes: r.content.byteLength,
			})),
			resolvedPaths,
			...outcomeUnknownOf(error),
		},
	});
}
