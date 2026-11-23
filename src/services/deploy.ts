/**
 * Deploy services: resolve what a deploy sends, and deploy it.
 *
 * Shared by the CLI (`deploy`, `watch`) and embedders. Typed results,
 * `C8ctlError`s, cancellation through `ctx.signal`, and no output of
 * their own (see `C8ctlContext`).
 */

import { extname } from "node:path";
import {
	type CamundaClient,
	TenantId,
} from "@camunda8/orchestration-cluster-api";
import {
	type C8ctlContext,
	C8ctlError,
	type C8ctlErrorCode,
	cancelledError,
	createTargetClient,
	emit,
	isRecord,
	type ProblemDetail,
	resolveTarget,
	type Target,
	throwIfCancelled,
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
	rejectSelectionFlagsForDescriptor,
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
	/** Extensions a directory scan collects. Default: `.bpmn`, `.dmn`, `.form`. */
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
}

function notifier(ctx: C8ctlContext): Notify {
	return (message) => emit(ctx, { type: "notice", message });
}

function toDeployFile(resource: ResourceFile): DeployFile {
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
 * cluster. Default scans use the given extensions as-is (no server
 * version check).
 */
export async function resolveDeployment(
	input: ResolveDeploymentInput,
	ctx: C8ctlContext = {},
): Promise<ResolveDeploymentResult> {
	throwIfCancelled(ctx);
	const notify = notifier(ctx);
	const plan = planDeployPaths(input.paths, { notify });
	rejectFlagsForDescriptors(plan, input);
	const collected = collectResourcesForPaths(
		input.paths,
		input.force,
		input.extensions ?? DEPLOYABLE_EXTENSIONS,
		true,
		plan,
		notify,
	);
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
 * older clusters.
 */
export async function checkServerSupportsExtensions(
	client: CamundaClient,
	warn: (message: string) => void,
): Promise<boolean> {
	try {
		const topology = await client.getTopology();
		const version = String(topology.gatewayVersion ?? "");
		const result = meetsMinExtensionVersion(version);
		if (result === null) {
			warn(
				`Could not parse server version "${version}" — assuming extended extensions are NOT supported.`,
			);
			return false;
		}
		return result;
	} catch {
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
 * Deploy the files that `paths` resolve to.
 *
 * @throws {C8ctlError} `invalid-input`, `invalid-config`, `empty-selection`,
 *   `read-error`, `no-deployable-files`, `duplicate-definition-ids`,
 *   `duplicate-resource-names`, `profile-not-found` before any request;
 *   `connection-failed`, `unauthorized`, `forbidden`, `payload-too-large`,
 *   `deployment-rejected`, `unknown` for the request;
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

	const { config, defaultTenantId } = resolveTarget(input.target, ctx);
	const tenantId = input.tenantId ?? defaultTenantId ?? "<default>";

	let plan = hostOptions.plan;
	if (!plan) {
		plan = planDeployPaths(input.paths, { notify });
		rejectFlagsForDescriptors(plan, input);
	}

	const client = createTargetClient(config, ctx);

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
			: await checkServerSupportsExtensions(client, warn);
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
	const collected = collectResourcesForPaths(
		input.paths,
		input.force,
		extensions,
		serverSupportsExtensions,
		plan,
		notify,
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

const NETWORK_ERROR_CODES = new Set([
	"ECONNREFUSED",
	"ENOTFOUND",
	"EHOSTUNREACH",
	"ECONNRESET",
	"ETIMEDOUT",
]);

/** The first Node.js error code in the error's `cause` chain. */
function networkCodeOf(error: unknown): string | undefined {
	let current: unknown = error;
	for (let depth = 0; depth < 5 && isRecord(current); depth++) {
		if (typeof current.code === "string") return current.code;
		current = current.cause;
	}
	return undefined;
}

function isNetworkError(error: unknown): boolean {
	const code = networkCodeOf(error);
	if (code !== undefined) return NETWORK_ERROR_CODES.has(code);
	return isRecord(error) && error.name === "NetworkSdkError";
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
	const raw = isRecord(error) ? error : {};
	const status = typeof raw.status === "number" ? raw.status : undefined;
	const title = typeof raw.title === "string" ? raw.title : undefined;
	const problem: ProblemDetail | undefined =
		status !== undefined || title !== undefined
			? {
					...(typeof raw.type === "string" ? { type: raw.type } : {}),
					...(title === undefined ? {} : { title }),
					...(status === undefined ? {} : { status }),
					...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
					...(typeof raw.instance === "string"
						? { instance: raw.instance }
						: {}),
				}
			: undefined;

	let code: C8ctlErrorCode;
	if (isNetworkError(error)) {
		code = "connection-failed";
	} else if (status === 401 || title === "UNAUTHENTICATED") {
		code = "unauthorized";
	} else if (status === 403 || title === "PERMISSION_DENIED") {
		code = "forbidden";
	} else if (status === 413) {
		code = "payload-too-large";
	} else if (problem) {
		code = "deployment-rejected";
	} else {
		code = "unknown";
	}

	const message =
		status === 413
			? "Payload too large (HTTP 413)"
			: (title ??
				(error instanceof Error && error.message ? error.message : undefined) ??
				(typeof raw.message === "string" ? raw.message : undefined) ??
				"Deployment request failed");

	return new C8ctlError(code, message, {
		cause: error,
		...(problem ? { problem } : {}),
		details: {
			attempted: resources.map((r) => ({
				path: r.path,
				name: r.name,
				bytes: r.content.byteLength,
			})),
			resolvedPaths,
		},
	});
}
