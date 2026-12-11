/**
 * Project scaffolding for `c8ctl setup`.
 *
 * The blueprints are intentionally curated here and are not exposed as
 * a CLI command. Files are enumerated through GitHub's tree API and each file
 * is downloaded from its raw URL, so setup does not require git.
 *
 * Scaffolding is idempotent: a finished scaffold carries a marker file
 * (`.c8ctl-blueprint.json`) with its blueprint id and file list. A rerun
 * against the same blueprint reuses the directory without touching the
 * network; a directory marked with a different blueprint — or a foreign
 * non-empty directory — is an actionable error, never an overwrite.
 */

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isRecord } from "../../src/core/index.ts";

export interface BlueprintSource {
	readonly owner: string;
	readonly repo: string;
	readonly ref: string;
	readonly path: string;
}

interface SetupBlueprintBase {
	readonly id: string;
	readonly name: string;
	readonly guideUrl: string;
	readonly source: BlueprintSource;
	/** The example BPMN file, relative to the scaffolded project root. */
	readonly processFile: string;
}

export type SetupBlueprint =
	| (SetupBlueprintBase & {
			readonly startMode: "auto";
			/** Variables for the first process instance, if the model needs them. */
			readonly startVariables?: Record<string, unknown>;
			readonly nextSteps: (context: {
				readonly projectDir: string;
				readonly processInstanceKey: string;
			}) => readonly string[];
	  })
	| (SetupBlueprintBase & {
			readonly startMode: "tasklist";
			readonly nextSteps: (context: {
				readonly projectDir: string;
			}) => readonly string[];
	  });

export const AI_AGENT_BLUEPRINT_ID = "ai-agent-chat-with-tools";
export const DEFAULT_SETUP_BLUEPRINT_ID = AI_AGENT_BLUEPRINT_ID;

// The mission decision reads these; the upstream quick-start's
// "full send" launch. Shared between the start call and the rerun
// suggestion so the two cannot drift.
const ROCKET_LAUNCH_START_VARIABLES = { missionName: "Apollo", fuelLevel: 80 };
const AI_AGENT_START_VARIABLES = {
	inputText: "write me a recipe, start with a joke",
};
const AI_AGENT_REPEAT_VARIABLES = {
	inputText: "write me a haiku about the ocean",
};

export const SETUP_BLUEPRINTS = [
	{
		id: AI_AGENT_BLUEPRINT_ID,
		name: "AI Agent Chat With Tools",
		guideUrl:
			"https://github.com/camunda/camunda-8-tutorials/tree/main/solutions/ai-agent-chat-with-tools",
		source: {
			owner: "camunda",
			repo: "camunda-8-tutorials",
			ref: "main",
			path: "solutions/ai-agent-chat-with-tools",
		},
		processFile: "ai-agent-chat-with-tools.bpmn",
		startMode: "auto",
		startVariables: AI_AGENT_START_VARIABLES,
		// Same labeled-line structure as Rocket Launch (see below) — both
		// boxes stay interchangeable up to the blueprint-specific extra,
		// which here is starting another request from Tasklist. The
		// credentials line is not repeated: the Watch-it line above
		// already named them, and Tasklist uses the same login.
		nextSteps: ({ projectDir, processInstanceKey }) => [
			"Process instance is running on the local cluster.",
			`Watch it:   http://localhost:8080/operate/processes/${processInstanceKey}`,
			"            (login using demo / demo as username / password)",
			`Inspect it: c8ctl get process-instance ${processInstanceKey} --profile local`,
			'Use tenant: c8ctl use tenant "<default>"',
			`Run again:  c8ctl run "${join(projectDir, "ai-agent-chat-with-tools.bpmn")}" --profile local --variables '${JSON.stringify(AI_AGENT_REPEAT_VARIABLES)}'`,
			"Tasklist:   http://localhost:8080/tasklist",
			'            start another instance via the "How can I help you today?" form (inputText)',
		],
	},
	{
		id: "rocket-launch",
		name: "Rocket Launch",
		guideUrl:
			"https://docs.camunda.io/docs/guides/getting-started-hello-world/",
		source: {
			owner: "camunda",
			repo: "camunda-8-get-started",
			ref: "main",
			path: "1-rocket-launch",
		},
		processFile: "rocket-launch.bpmn",
		startMode: "auto",
		startVariables: ROCKET_LAUNCH_START_VARIABLES,
		// Fully automated: setup already deployed and launched an
		// instance, so the next step is looking at it. The deeplink opens
		// the started instance in Operate directly — no filter clearing.
		// The rerun pins both the local profile and default tenant: session
		// state or CAMUNDA_DEFAULT_TENANT_ID may point elsewhere. It carries
		// the same start variables setup used, or the mission decision
		// incidents; the JSON is
		// single-quoted, which cmd.exe does not strip — cmd users quote
		// the other way around. The run path is quoted: the working
		// directory may contain spaces. All lines stay printable ASCII so
		// the box keeps its borders.
		nextSteps: ({ projectDir, processInstanceKey }) => [
			"Process instance is running on the local cluster.",
			`Watch it:   http://localhost:8080/operate/processes/${processInstanceKey}`,
			"            (login using demo / demo as username / password)",
			`Inspect it: c8ctl get process-instance ${processInstanceKey} --profile local`,
			'Use tenant: c8ctl use tenant "<default>"',
			`Run again:  c8ctl run "${join(projectDir, "rocket-launch.bpmn")}" --profile local --variables '${JSON.stringify(ROCKET_LAUNCH_START_VARIABLES)}'`,
		],
	},
] as const satisfies readonly SetupBlueprint[];

export interface BlueprintResponse {
	readonly ok: boolean;
	readonly status: number;
	readonly statusText: string;
	json(): Promise<unknown>;
	arrayBuffer(): Promise<ArrayBuffer>;
}

export type BlueprintFetch = (
	url: string,
	init: {
		headers: Record<string, string>;
		signal: AbortSignal;
	},
) => Promise<BlueprintResponse>;

export type BlueprintProgressPhase =
	| "listing"
	| "downloading"
	| "writing"
	| "complete";

export interface BlueprintProgress {
	readonly phase: BlueprintProgressPhase;
	readonly message: string;
	readonly totalFiles?: number;
}

export interface ScaffoldSetupBlueprintOptions {
	readonly id: string;
	/** Exact project directory. Defaults to `<cwd>/<blueprint id>`. */
	readonly destinationDir?: string;
	/** Base directory used when `destinationDir` is relative or omitted. */
	readonly cwd?: string;
	readonly fetch?: BlueprintFetch;
	readonly onProgress?: (event: BlueprintProgress) => void;
	readonly timeoutMs?: number;
}

export interface ScaffoldedSetupBlueprint {
	readonly blueprint: SetupBlueprint;
	readonly directory: string;
	readonly files: string[];
}

export interface SetupBlueprintRemoval {
	readonly blueprint: Pick<SetupBlueprint, "id" | "name">;
	readonly directory: string;
	readonly files: readonly string[];
	readonly markerContent: string;
}

export interface SetupBlueprintRemovalResult {
	readonly removedFiles: readonly string[];
	readonly remainingFiles: readonly string[];
	readonly directoryExists: boolean;
}

export class BlueprintScaffoldError extends Error {
	readonly hint?: string;

	constructor(
		message: string,
		options: { hint?: string; cause?: unknown } = {},
	) {
		super(message, { cause: options.cause });
		this.name = "BlueprintScaffoldError";
		this.hint = options.hint;
	}
}

interface GitHubTreeEntry {
	readonly path: string;
	readonly type: string;
}

interface DownloadedFile {
	readonly relativePath: string;
	readonly contents: Buffer;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** The curated blueprint with this id; throws an error listing the valid ids. */
export function setupBlueprintById(id: string): SetupBlueprint {
	const blueprint = SETUP_BLUEPRINTS.find((candidate) => candidate.id === id);
	if (blueprint) return blueprint;
	const ids = SETUP_BLUEPRINTS.map((candidate) => candidate.id).join(", ");
	throw new BlueprintScaffoldError(
		`Unknown blueprint "${id}". Available blueprints: ${ids}.`,
	);
}

function githubCommitUrl(source: BlueprintSource): string {
	return (
		`https://api.github.com/repos/${source.owner}/${source.repo}/commits/` +
		encodeURIComponent(source.ref)
	);
}

function githubTreeUrl(source: BlueprintSource, revision: string): string {
	return (
		`https://api.github.com/repos/${source.owner}/${source.repo}/git/trees/` +
		`${encodeURIComponent(revision)}?recursive=1`
	);
}

function encodeGitHubPath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}

function rawFileUrl(
	source: BlueprintSource,
	revision: string,
	path: string,
): string {
	return (
		`https://raw.githubusercontent.com/${source.owner}/${source.repo}/` +
		`${encodeURIComponent(revision)}/${encodeGitHubPath(path)}`
	);
}

function githubHeaders(): Record<string, string> {
	return {
		Accept: "application/vnd.github+json",
		"User-Agent": "c8ctl",
		"X-GitHub-Api-Version": "2022-11-28",
	};
}

async function request<T>({
	fetch,
	url,
	timeoutMs,
	failureMessage,
	read,
}: {
	fetch: BlueprintFetch;
	url: string;
	timeoutMs: number;
	failureMessage: string;
	read: (response: BlueprintResponse) => Promise<T>;
}): Promise<T> {
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	try {
		const response = await fetch(url, {
			headers: githubHeaders(),
			signal: controller.signal,
		});
		if (!response.ok) {
			throw new BlueprintScaffoldError(
				`${failureMessage}: HTTP ${response.status} ${response.statusText} (${url}).`,
			);
		}
		return await read(response);
	} catch (error) {
		if (error instanceof BlueprintScaffoldError) throw error;
		throw new BlueprintScaffoldError(
			`${failureMessage}${timedOut ? ` after ${timeoutMs / 1000}s` : ""}.`,
			{
				hint: "Check your network connection. If you use a proxy, make sure Node.js is configured to use it.",
				cause: error,
			},
		);
	} finally {
		clearTimeout(timer);
	}
}

function parseCommitSha(value: unknown): string {
	if (
		isRecord(value) &&
		typeof value.sha === "string" &&
		/^[0-9a-f]{40}$/i.test(value.sha)
	) {
		return value.sha;
	}
	throw new BlueprintScaffoldError(
		"GitHub returned an unexpected blueprint revision.",
		{
			hint: "Try again later; the GitHub commit response format may have changed.",
		},
	);
}

function isGitHubTreeEntry(value: unknown): value is GitHubTreeEntry {
	return (
		isRecord(value) &&
		typeof value.path === "string" &&
		typeof value.type === "string"
	);
}

function parseGitHubTree(value: unknown): GitHubTreeEntry[] {
	if (!isRecord(value) || !Array.isArray(value.tree)) {
		throw new BlueprintScaffoldError(
			"GitHub returned an unexpected blueprint file list.",
			{
				hint: "Try again later; the GitHub tree response format may have changed.",
			},
		);
	}
	if (value.truncated === true) {
		throw new BlueprintScaffoldError(
			"GitHub returned a truncated blueprint file list; the project was not written.",
			{ hint: "Try again later or reduce the blueprint size." },
		);
	}
	return value.tree.map((entry) => {
		if (!isGitHubTreeEntry(entry)) {
			throw new BlueprintScaffoldError(
				"GitHub returned an unexpected entry in the blueprint file list.",
			);
		}
		return { path: entry.path, type: entry.type };
	});
}

function isSafeRelativePath(path: string): boolean {
	return (
		path.length > 0 &&
		!path.startsWith("/") &&
		!/^[A-Za-z]:/.test(path) &&
		!path.includes("\\") &&
		!path.includes("\0") &&
		path
			.split("/")
			.every((part) => part !== "" && part !== "." && part !== "..")
	);
}

function projectFilePaths(
	tree: readonly GitHubTreeEntry[],
	source: BlueprintSource,
): string[] {
	const prefix = `${source.path}/`;
	return tree
		.filter((entry) => entry.type === "blob" && entry.path.startsWith(prefix))
		.map((entry) => entry.path.slice(prefix.length))
		.map((relativePath) => {
			if (!isSafeRelativePath(relativePath)) {
				throw new BlueprintScaffoldError(
					`GitHub returned an unsafe path in the blueprint: ${source.path}/${relativePath}.`,
				);
			}
			return relativePath;
		})
		.sort();
}

function assertDestinationAvailable(directory: string): void {
	if (!existsSync(directory)) return;
	if (!statSync(directory).isDirectory()) {
		throw new BlueprintScaffoldError(
			`Blueprint destination ${directory} already exists and is not a directory.`,
			{ hint: "Choose an empty or new destination directory." },
		);
	}
	if (readdirSync(directory).length > 0) {
		throw new BlueprintScaffoldError(
			`Blueprint destination ${directory} already exists and is not empty.`,
			{
				hint: "Choose an empty or new destination directory; existing files are never overwritten.",
			},
		);
	}
}

// ── Idempotency marker ─────────────────────────────────────────────

/** Written into every finished scaffold; makes a rerun reuse the project. */
const MARKER_FILE = ".c8ctl-blueprint.json";

interface BlueprintMarker {
	readonly id: string;
	readonly files: string[];
}

function isBlueprintMarker(value: unknown): value is BlueprintMarker {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		Array.isArray(value.files) &&
		value.files.every((file) => typeof file === "string")
	);
}

/**
 * The marker of a previously scaffolded project, or undefined when the
 * directory has none (fresh, empty, or foreign). A corrupt marker reads
 * as no marker: the directory is then foreign and refuses scaffolding.
 */
function readMarker(directory: string): BlueprintMarker | undefined {
	const markerPath = join(directory, MARKER_FILE);
	if (!existsSync(markerPath)) return undefined;
	try {
		const value: unknown = JSON.parse(readFileSync(markerPath, "utf-8"));
		if (isBlueprintMarker(value)) return { id: value.id, files: value.files };
	} catch {
		// Unreadable or invalid JSON — treat the directory as foreign.
	}
	return undefined;
}

function readRemovalMarker(
	directory: string,
	{
		ignoreInaccessibleMarker = false,
	}: { ignoreInaccessibleMarker?: boolean } = {},
): { marker: BlueprintMarker; content: string } | undefined {
	const rootInfo = lstatSync(directory, { throwIfNoEntry: false });
	if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
		return undefined;
	}

	const markerPath = join(directory, MARKER_FILE);
	const markerInfo = (() => {
		try {
			return lstatSync(markerPath, { throwIfNoEntry: false });
		} catch (error) {
			if (
				ignoreInaccessibleMarker &&
				isRecord(error) &&
				(error.code === "EACCES" || error.code === "EPERM")
			) {
				return undefined;
			}
			throw error;
		}
	})();
	if (!markerInfo) return undefined;
	if (markerInfo.isSymbolicLink() || !markerInfo.isFile()) {
		throw new BlueprintScaffoldError(
			`Cannot safely inspect the blueprint marker in ${directory}.`,
			{ hint: "Inspect the marker manually before removing this project." },
		);
	}

	const content = readFileSync(markerPath, "utf-8");
	let value: unknown;
	try {
		value = JSON.parse(content);
	} catch (error) {
		throw new BlueprintScaffoldError(
			`Cannot safely remove the blueprint in ${directory}: its marker is invalid.`,
			{
				hint: "Repair or remove the marker manually before trying again.",
				cause: error,
			},
		);
	}
	if (!isBlueprintMarker(value)) {
		throw new BlueprintScaffoldError(
			`Cannot safely remove the blueprint in ${directory}: its marker is invalid.`,
			{ hint: "Repair or remove the marker manually before trying again." },
		);
	}

	if (
		value.files.some(
			(file) => !isSafeRelativePath(file) || file === MARKER_FILE,
		) ||
		new Set(value.files).size !== value.files.length
	) {
		throw new BlueprintScaffoldError(
			`Cannot safely remove the blueprint in ${directory}: its file list is invalid.`,
			{ hint: "Repair or remove the marker manually before trying again." },
		);
	}

	return {
		marker: { id: value.id, files: value.files },
		content,
	};
}

/**
 * Find setup-generated blueprint projects in the current directory or its
 * immediate children. Markers remain removable after their catalog entry is
 * retired, so upgrades do not strand previously installed projects.
 */
export function planSetupBlueprintRemovals({
	cwd = process.cwd(),
	onError,
}: {
	cwd?: string;
	onError?: (directory: string, error: unknown) => void;
} = {}): SetupBlueprintRemoval[] {
	const root = resolve(cwd);
	const directories = [root];
	try {
		directories.push(
			...readdirSync(root, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => resolve(root, entry.name)),
		);
	} catch (error) {
		if (!onError) throw error;
		onError(root, error);
	}
	const seen = new Set<string>();
	const removals: SetupBlueprintRemoval[] = [];

	for (const directory of directories) {
		if (seen.has(directory)) continue;
		seen.add(directory);

		try {
			const result = readRemovalMarker(directory, {
				ignoreInaccessibleMarker: directory !== root,
			});
			if (!result) continue;
			const blueprint = SETUP_BLUEPRINTS.find(
				(candidate) => candidate.id === result.marker.id,
			) ?? {
				id: result.marker.id,
				name: result.marker.id,
			};
			removals.push({
				blueprint,
				directory,
				files: result.marker.files,
				markerContent: result.content,
			});
		} catch (error) {
			if (!onError) throw error;
			onError(directory, error);
		}
	}
	return removals;
}

function isWithinBlueprint(directory: string, candidate: string): boolean {
	const relativePath = relative(resolve(directory), resolve(candidate));
	return (
		relativePath === "" ||
		(relativePath !== ".." &&
			!relativePath.startsWith(`..${sep}`) &&
			!isAbsolute(relativePath))
	);
}

function hasSafeDirectoryChain(directory: string, candidate: string): boolean {
	const root = resolve(directory);
	const target = resolve(candidate);
	if (!isWithinBlueprint(root, target)) return false;
	const rootInfo = lstatSync(root, { throwIfNoEntry: false });
	if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
		return false;
	}
	const relativePath = relative(root, target);
	if (relativePath === "") return true;

	let current = root;
	for (const segment of relativePath.split(sep)) {
		current = join(current, segment);
		const info = lstatSync(current, { throwIfNoEntry: false });
		if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
	}
	return true;
}

/**
 * Remove only files listed by a valid setup marker. The caller must display
 * the file list and get explicit confirmation before calling this function.
 */
export function removeSetupBlueprint(
	removal: SetupBlueprintRemoval,
): SetupBlueprintRemovalResult {
	const directory = resolve(removal.directory);
	const current = readRemovalMarker(directory);
	if (
		!current ||
		current.content !== removal.markerContent ||
		current.marker.id !== removal.blueprint.id
	) {
		throw new BlueprintScaffoldError(
			`The blueprint in ${directory} changed after the removal preview. Review it and try again.`,
		);
	}

	const rootInfo = lstatSync(directory, { throwIfNoEntry: false });
	if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
		throw new BlueprintScaffoldError(
			`Cannot safely remove the blueprint in ${directory}: its project directory changed.`,
		);
	}

	const removedFiles: string[] = [];
	const remainingFiles: string[] = [];
	for (const relativePath of current.marker.files) {
		let parent = directory;
		let missingParent = false;
		let unsafeParent = false;
		for (const segment of relativePath.split("/").slice(0, -1)) {
			parent = join(parent, segment);
			const parentInfo = lstatSync(parent, { throwIfNoEntry: false });
			if (!parentInfo) {
				missingParent = true;
				break;
			}
			if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
				unsafeParent = true;
				break;
			}
		}
		if (missingParent) continue;
		if (unsafeParent) {
			remainingFiles.push(relativePath);
			continue;
		}

		const target = join(parent, relativePath.split("/").at(-1) ?? "");
		if (!isWithinBlueprint(directory, target)) {
			throw new BlueprintScaffoldError(
				`Cannot safely remove the blueprint file ${relativePath} from ${directory}.`,
			);
		}
		const targetInfo = lstatSync(target, { throwIfNoEntry: false });
		if (!targetInfo) continue;
		if (targetInfo.isSymbolicLink() || targetInfo.isFile()) {
			unlinkSync(target);
			removedFiles.push(relativePath);
		} else {
			remainingFiles.push(relativePath);
		}
	}

	if (remainingFiles.length === 0) {
		const markerPath = join(directory, MARKER_FILE);
		if (readFileSync(markerPath, "utf-8") !== removal.markerContent) {
			throw new BlueprintScaffoldError(
				`The blueprint marker in ${directory} changed during removal. Review it and try again.`,
			);
		}
		unlinkSync(markerPath);
		removedFiles.push(MARKER_FILE);
	} else {
		remainingFiles.push(MARKER_FILE);
	}

	const parentDirectories = new Set<string>();
	for (const relativePath of current.marker.files) {
		let parent = dirname(join(directory, ...relativePath.split("/")));
		while (parent !== directory) {
			parentDirectories.add(parent);
			const next = dirname(parent);
			if (next === parent) break;
			parent = next;
		}
	}
	for (const parent of [...parentDirectories].sort(
		(left, right) => right.length - left.length,
	)) {
		if (
			hasSafeDirectoryChain(directory, parent) &&
			readdirSync(parent).length === 0
		) {
			rmdirSync(parent);
		}
	}

	const finalRootInfo = lstatSync(directory, { throwIfNoEntry: false });
	if (
		resolve(directory) !== resolve(process.cwd()) &&
		finalRootInfo?.isDirectory() &&
		!finalRootInfo.isSymbolicLink() &&
		readdirSync(directory).length === 0
	) {
		rmdirSync(directory);
	}

	return {
		removedFiles,
		remainingFiles,
		directoryExists: existsSync(directory),
	};
}

function destinationPath(directory: string, relativePath: string): string {
	return join(directory, ...relativePath.split("/"));
}

async function downloadFiles({
	blueprint,
	revision,
	paths,
	fetch,
	timeoutMs,
}: {
	blueprint: SetupBlueprint;
	revision: string;
	paths: readonly string[];
	fetch: BlueprintFetch;
	timeoutMs: number;
}): Promise<DownloadedFile[]> {
	const files: DownloadedFile[] = [];
	for (const relativePath of paths) {
		const contents = await request({
			fetch,
			url: rawFileUrl(
				blueprint.source,
				revision,
				`${blueprint.source.path}/${relativePath}`,
			),
			timeoutMs,
			failureMessage: `Could not download ${relativePath} from GitHub`,
			read: async (response) => Buffer.from(await response.arrayBuffer()),
		});
		files.push({ relativePath, contents });
	}
	return files;
}

function writeFiles(
	directory: string,
	files: readonly DownloadedFile[],
	blueprint: SetupBlueprint,
): void {
	mkdirSync(directory, { recursive: true });
	for (const file of files) {
		const destination = destinationPath(directory, file.relativePath);
		mkdirSync(dirname(destination), { recursive: true });
		writeFileSync(destination, file.contents, { flag: "wx" });
	}
	// The marker goes last: its presence proves the scaffold completed.
	const marker: BlueprintMarker = {
		id: blueprint.id,
		files: files.map((file) => file.relativePath),
	};
	writeFileSync(
		join(directory, MARKER_FILE),
		`${JSON.stringify(marker, null, 2)}\n`,
		{ flag: "wx" },
	);
}

/** Download one curated setup blueprint into a new or empty directory. */
export async function scaffoldSetupBlueprint({
	id,
	destinationDir,
	cwd = process.cwd(),
	fetch = globalThis.fetch,
	onProgress,
	timeoutMs = DEFAULT_TIMEOUT_MS,
}: ScaffoldSetupBlueprintOptions): Promise<ScaffoldedSetupBlueprint> {
	const blueprint = setupBlueprintById(id);
	const directory = resolve(cwd, destinationDir ?? blueprint.id);

	// Idempotent rerun: a directory marked with this blueprint is reused
	// as-is — no suffixed copies, no network, no overwrite.
	const marker = readMarker(directory);
	if (marker) {
		if (marker.id === blueprint.id) {
			// A marker alone is not proof of a complete project: a file may
			// have been deleted since. Refuse to reuse a partial scaffold —
			// deploying it would fail later with a less obvious error.
			const missing = marker.files.filter(
				(file) => !existsSync(destinationPath(directory, file)),
			);
			if (missing.length > 0) {
				throw new BlueprintScaffoldError(
					`Blueprint project ${directory} is incomplete: ${missing.join(", ")} missing.`,
					{
						hint: "Remove the directory and re-run to scaffold the blueprint fresh; existing files are never overwritten.",
					},
				);
			}
			onProgress?.({
				phase: "complete",
				message: `${blueprint.name} is already set up in ${directory}.`,
				totalFiles: marker.files.length,
			});
			return { blueprint, directory, files: marker.files };
		}
		throw new BlueprintScaffoldError(
			`Blueprint destination ${directory} already contains the "${marker.id}" blueprint.`,
			{
				hint: "Remove the directory to start over; existing files are never overwritten.",
			},
		);
	}
	assertDestinationAvailable(directory);

	onProgress?.({
		phase: "listing",
		message: `Fetching the ${blueprint.name} file list…`,
	});
	const revision = parseCommitSha(
		await request({
			fetch,
			url: githubCommitUrl(blueprint.source),
			timeoutMs,
			failureMessage: "Could not resolve the blueprint revision from GitHub",
			read: (response) => response.json(),
		}),
	);
	const tree = await request({
		fetch,
		url: githubTreeUrl(blueprint.source, revision),
		timeoutMs,
		failureMessage: "Could not fetch the blueprint file list from GitHub",
		read: (response) => response.json(),
	});
	const files = projectFilePaths(parseGitHubTree(tree), blueprint.source);
	if (files.length === 0) {
		throw new BlueprintScaffoldError(
			`GitHub did not list any files for ${blueprint.name}.`,
		);
	}

	onProgress?.({
		phase: "downloading",
		message: `Downloading ${files.length} ${blueprint.name} files…`,
		totalFiles: files.length,
	});
	const downloaded = await downloadFiles({
		blueprint,
		revision,
		paths: files,
		fetch,
		timeoutMs,
	});

	onProgress?.({
		phase: "writing",
		message: `Writing ${blueprint.name} to ${directory}…`,
		totalFiles: files.length,
	});
	assertDestinationAvailable(directory);
	writeFiles(directory, downloaded, blueprint);
	onProgress?.({
		phase: "complete",
		message: `${blueprint.name} is ready in ${directory}.`,
		totalFiles: files.length,
	});

	return { blueprint, directory, files };
}
