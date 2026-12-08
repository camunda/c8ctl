import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fchmodSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	applyEdits,
	createScanner,
	findNodeAtLocation,
	modify,
	type ParseError,
	type ParseOptions,
	parse,
	parseTree,
	SyntaxKind,
} from "jsonc-parser";
import { isRecord } from "../../core/index.ts";
import { executableIsOnPath } from "./skills-install-helpers.ts";

export const DOCS_MCP_URL = "https://camunda-docs.mcp.kapa.ai";

export interface McpHarness {
	readonly id: string;
	readonly path: string;
	readonly key: "mcpServers" | "servers";
	readonly directories: readonly string[];
	readonly executable?: string;
	readonly stdioType?: "stdio" | "local";
}

export interface McpChange {
	server: string;
	status:
		| "installed"
		| "updated"
		| "removed"
		| "unchanged"
		| "absent"
		| "preserved";
	config?: Record<string, unknown>;
}

export interface McpConfigPlan {
	harness: string;
	path: string;
	targetPath: string;
	original: string | undefined;
	content: string;
	mode: number;
	changes: McpChange[];
}

function buildHarnesses({
	env = process.env,
	home,
	platform = process.platform,
}: {
	env?: Readonly<Record<string, string | undefined>>;
	home?: string;
	platform?: string;
} = {}): McpHarness[] {
	const userHome =
		home ??
		(platform === "win32"
			? env.USERPROFILE || env.HOME || homedir()
			: env.HOME || homedir());
	const appData =
		platform === "darwin"
			? join(userHome, "Library", "Application Support")
			: platform === "win32"
				? env.APPDATA || join(userHome, "AppData", "Roaming")
				: env.XDG_CONFIG_HOME || join(userHome, ".config");
	const claude = env.CLAUDE_CONFIG_DIR || join(userHome, ".claude");
	const copilot = env.COPILOT_HOME || join(userHome, ".copilot");
	const harnesses: McpHarness[] = [
		{
			id: "claude-code",
			path: join(env.CLAUDE_CONFIG_DIR || userHome, ".claude.json"),
			key: "mcpServers",
			directories: [claude],
			executable: "claude",
			stdioType: "stdio",
		},
		{
			id: "github-copilot",
			path: join(copilot, "mcp-config.json"),
			key: "mcpServers",
			directories: [copilot],
			executable: "copilot",
			stdioType: "local",
		},
		{
			id: "cursor",
			path: join(userHome, ".cursor", "mcp.json"),
			key: "mcpServers",
			directories: [join(userHome, ".cursor"), join(appData, "Cursor")],
			executable: "cursor",
			stdioType: "stdio",
		},
		{
			id: "vscode",
			path: join(appData, "Code", "User", "mcp.json"),
			key: "servers",
			directories: [join(appData, "Code")],
			executable: "code",
			stdioType: "stdio",
		},
	];
	if (platform === "darwin" || platform === "win32") {
		harnesses.push({
			id: "claude-desktop",
			path: join(appData, "Claude", "claude_desktop_config.json"),
			key: "mcpServers",
			directories: [join(appData, "Claude")],
		});
	}
	return harnesses;
}

/**
 * The MCP harnesses detectable on this machine, by the same rules
 * `planMcpConfigs` uses when no harness is named: config file, config
 * directory, or executable on PATH. Callers that treat "no harness" as
 * a soft skip (the setup wizard) probe with this before invoking the
 * install, so an absent harness never becomes a command failure.
 */
export function detectMcpHarnesses({
	env = process.env,
	home,
	platform = process.platform,
}: {
	env?: Readonly<Record<string, string | undefined>>;
	home?: string;
	platform?: string;
} = {}): McpHarness[] {
	return buildHarnesses({ env, home, platform }).filter(
		(harness) =>
			existsSync(harness.path) ||
			harness.directories.some((directory) => existsSync(directory)) ||
			(harness.executable !== undefined &&
				executableIsOnPath({
					name: harness.executable,
					env,
					platform,
				})),
	);
}

const HARNESS_ALIASES: Readonly<Record<string, string>> = {
	claude: "claude-code",
	copilot: "github-copilot",
	code: "vscode",
};

function resolveHarnessIds(requested: readonly string[]): string[] {
	return [
		...new Set(
			requested.map((name) => {
				const id = name.trim().toLowerCase();
				return Object.hasOwn(HARNESS_ALIASES, id) ? HARNESS_ALIASES[id] : id;
			}),
		),
	];
}

function requireHarness(
	harnesses: readonly McpHarness[],
	id: string,
): McpHarness {
	const harness = harnesses.find((candidate) => candidate.id === id);
	if (!harness) {
		throw new Error(
			`Unsupported MCP harness '${id}' on ${process.platform}. Choose: ${harnesses.map((candidate) => candidate.id).join(", ")}.`,
		);
	}
	return harness;
}

function selectHarnesses(requested: readonly string[]): McpHarness[] {
	const harnesses = buildHarnesses();
	if (requested.length > 0) {
		return resolveHarnessIds(requested).map((id) =>
			requireHarness(harnesses, id),
		);
	}
	const detected = detectMcpHarnesses();
	if (detected.length === 0) {
		throw new Error(
			`No supported MCP harness was detected. Specify a harness: ${harnesses.map((harness) => harness.id).join(", ")}.`,
		);
	}
	return detected;
}

function docsEntry(harness: McpHarness): Record<string, unknown> {
	if (harness.id === "claude-desktop") {
		return process.platform === "win32"
			? {
					command: "cmd.exe",
					args: ["/d", "/c", "npx", "-y", "mcp-remote", DOCS_MCP_URL],
				}
			: { command: "npx", args: ["-y", "mcp-remote", DOCS_MCP_URL] };
	}
	return {
		...(harness.id === "cursor" ? {} : { type: "http" }),
		url: DOCS_MCP_URL,
	};
}

function isOrchestrationEntry(entry: unknown): boolean {
	if (!isRecord(entry) || !Array.isArray(entry.args)) return false;
	const [script, command, flag, profile] = entry.args;
	return (
		typeof entry.command === "string" &&
		entry.command.length > 0 &&
		entry.args.length === 4 &&
		typeof script === "string" &&
		["index.js", "index.ts"].includes(basename(script)) &&
		command === "mcp-proxy" &&
		flag === "--profile" &&
		typeof profile === "string" &&
		isRecord(entry.env) &&
		typeof entry.env.C8CTL_DATA_DIR === "string"
	);
}

function findCommaOffset(
	content: string,
	start: number,
	end: number,
): number | undefined {
	const scanner = createScanner(content, true);
	scanner.setPosition(start);
	while (scanner.getPosition() < end) {
		const token = scanner.scan();
		const offset = scanner.getTokenOffset();
		if (token === SyntaxKind.EOF || offset >= end) return undefined;
		if (token === SyntaxKind.CommaToken) return offset;
	}
	return undefined;
}

function removeJsoncProperty({
	content,
	objectPath,
	propertyName,
	parseOptions,
}: {
	content: string;
	objectPath: string[];
	propertyName: string;
	parseOptions: ParseOptions;
}): string {
	const errors: ParseError[] = [];
	const root = parseTree(content, errors, parseOptions);
	if (!root || errors.length > 0) {
		throw new Error(
			`Cannot safely remove MCP entry '${propertyName}' from an invalid configuration.`,
		);
	}
	const object = findNodeAtLocation(root, objectPath);
	if (object?.type !== "object" || !object.children) {
		throw new Error(
			`Cannot safely remove MCP entry '${propertyName}' from its configuration.`,
		);
	}
	const property = object.children.find(
		(candidate) =>
			candidate.type === "property" &&
			candidate.children?.[0]?.value === propertyName,
	);
	if (!property) {
		throw new Error(
			`Cannot safely remove MCP entry '${propertyName}' from its configuration.`,
		);
	}

	const propertyIndex = object.children.indexOf(property);
	const previous = object.children[propertyIndex - 1];
	const next = object.children[propertyIndex + 1];
	const propertyEnd = property.offset + property.length;
	const deletionRanges: Array<{ offset: number; length: number }> = [
		{ offset: property.offset, length: property.length },
	];
	if (next) {
		const followingComma = findCommaOffset(content, propertyEnd, next.offset);
		if (followingComma === undefined) {
			throw new Error(
				`Cannot safely remove MCP entry '${propertyName}' from its configuration.`,
			);
		}
		deletionRanges.push({ offset: followingComma, length: 1 });
	} else {
		if (previous) {
			const precedingComma = findCommaOffset(
				content,
				previous.offset + previous.length,
				property.offset,
			);
			if (precedingComma === undefined) {
				throw new Error(
					`Cannot safely remove MCP entry '${propertyName}' from its configuration.`,
				);
			}
			deletionRanges.push({ offset: precedingComma, length: 1 });
		}
		const trailingComma = findCommaOffset(
			content,
			propertyEnd,
			object.offset + object.length - 1,
		);
		if (trailingComma !== undefined) {
			deletionRanges.push({ offset: trailingComma, length: 1 });
		}
	}

	let updated = content;
	for (const { offset, length } of deletionRanges.sort(
		(left, right) => right.offset - left.offset,
	)) {
		updated = updated.slice(0, offset) + updated.slice(offset + length);
	}
	return updated;
}

/**
 * Rewrite only the fields c8ctl manages in an owned entry, so
 * client-added keys (a `tools` allowlist, extra env vars) and JSONC
 * comments survive a drift update.
 */
function updateManagedEntry({
	content,
	path,
	current,
	expected,
}: {
	content: string;
	path: string[];
	current: Record<string, unknown>;
	expected: Record<string, unknown>;
}): string {
	const formattingOptions = {
		insertSpaces: true,
		tabSize: 2,
		eol: content.includes("\r\n") ? "\r\n" : "\n",
	};
	const edit = (keyPath: string[], value: unknown): void => {
		content = applyEdits(
			content,
			modify(content, keyPath, value, { formattingOptions }),
		);
	};
	for (const [key, value] of Object.entries(expected)) {
		const currentEnv = isRecord(current.env) ? current.env : undefined;
		if (key === "env" && isRecord(value) && currentEnv) {
			for (const [envKey, envValue] of Object.entries(value)) {
				if (!isDeepStrictEqual(currentEnv[envKey], envValue)) {
					edit([...path, "env", envKey], envValue);
				}
			}
			continue;
		}
		if (!isDeepStrictEqual(current[key], value)) edit([...path, key], value);
	}
	// The harness transport type is the only managed key an older install
	// could have written that the current shape no longer sets.
	if (Object.hasOwn(current, "type") && !Object.hasOwn(expected, "type")) {
		edit([...path, "type"], undefined);
	}
	return content;
}

function readOptionalFile(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") return undefined;
		throw error;
	}
}

function matchesServerConfig(
	current: unknown,
	expected: Record<string, unknown>,
): boolean {
	return (
		isRecord(current) &&
		Object.entries(expected).every(
			([key, value]) =>
				Object.hasOwn(current, key) &&
				(isRecord(value)
					? matchesServerConfig(current[key], value)
					: isDeepStrictEqual(current[key], value)),
		)
	);
}

export function resolveMcpConfigTarget(configPath: string): string {
	const path = resolve(configPath);
	const existing = lstatSync(path, { throwIfNoEntry: false });
	return existing ? realpathSync(path) : path;
}

export function planMcpConfigs({
	requested,
	operation,
	docs,
	orchestration,
	alias,
	connection,
	preserveConflicts = false,
	onError,
}: {
	requested: readonly string[];
	operation: "install" | "uninstall";
	docs: boolean;
	orchestration: boolean;
	alias: string;
	connection?: Record<string, unknown>;
	preserveConflicts?: boolean;
	onError?: (harness: string, error: unknown) => void;
}): McpConfigPlan[] {
	type TargetPlans = {
		original: string | undefined;
		content: string;
		mode: number;
		plans: McpConfigPlan[];
	};
	const plans: McpConfigPlan[] = [];
	const plansByTarget = new Map<string, TargetPlans>();
	for (const harness of selectHarnesses(requested)) {
		try {
			const path = resolve(harness.path);
			const targetPath = resolveMcpConfigTarget(path);
			const existing = existsSync(targetPath);
			const previous = plansByTarget.get(targetPath);
			const original = previous
				? previous.original
				: readOptionalFile(targetPath);
			let content = previous ? previous.content : (original ?? "{}\n");
			const errors: ParseError[] = [];
			const parseOptions = {
				disallowComments: harness.id !== "vscode",
				allowTrailingComma: harness.id === "vscode",
			};
			const root = parseTree(content, errors, parseOptions);
			if (errors.length > 0 || !root || root.type !== "object") {
				throw new Error(
					`Invalid MCP config in ${path}. Repair it before continuing.`,
				);
			}
			const config: unknown = parse(content, undefined, parseOptions);
			if (!isRecord(config)) throw new Error(`Expected an object in ${path}.`);
			const servers = Object.hasOwn(config, harness.key)
				? config[harness.key]
				: {};
			if (!isRecord(servers)) {
				throw new Error(
					`Expected '${harness.key}' to be an object in ${path}.`,
				);
			}
			for (const node of [root, findNodeAtLocation(root, [harness.key])]) {
				const keys: unknown[] =
					node?.children?.map((property) => property.children?.[0]?.value) ??
					[];
				if (new Set(keys).size !== keys.length) {
					throw new Error(
						`Duplicate configuration keys in ${path}. Repair them before continuing.`,
					);
				}
			}
			const entries: Array<{
				name: string;
				config: Record<string, unknown>;
				docs: boolean;
			}> = [];
			if (orchestration) {
				entries.push({
					name: alias,
					config: {
						...(harness.stdioType ? { type: harness.stdioType } : {}),
						...connection,
					},
					docs: false,
				});
			}
			if (docs)
				entries.push({
					name: "camunda-docs",
					config: docsEntry(harness),
					docs: true,
				});

			const changes = entries.map((entry): McpChange => {
				const present = Object.hasOwn(servers, entry.name);
				const current = servers[entry.name];
				const matches =
					operation === "uninstall" && !entry.docs
						? isOrchestrationEntry(current)
						: matchesServerConfig(current, entry.config);
				// An entry c8ctl installed earlier can drift when the install
				// moved (another Node, a global vs. checkout install, a renamed
				// profile): it is still ours, so install updates it in place
				// instead of blocking a re-run. A foreign entry under the same
				// name still conflicts. The docs entry carries no local paths,
				// so only the orchestration entry can drift this way.
				const owned = !entry.docs && isOrchestrationEntry(current);
				if (present && !matches && !(operation === "install" && owned)) {
					if (operation === "uninstall" && preserveConflicts) {
						return { server: entry.name, status: "preserved" };
					}
					throw new Error(
						`MCP entry '${entry.name}' conflicts in ${path}. Inspect it before changing it${entry.docs ? "." : ", or choose another --alias."}`,
					);
				}
				const status =
					operation === "install"
						? !present
							? "installed"
							: matches
								? "unchanged"
								: "updated"
						: present
							? "removed"
							: "absent";
				if (status === "updated") {
					content = updateManagedEntry({
						content,
						path: [harness.key, entry.name],
						current: isRecord(current) ? current : {},
						expected: entry.config,
					});
				} else if (status === "installed") {
					content = applyEdits(
						content,
						modify(content, [harness.key, entry.name], entry.config, {
							formattingOptions: {
								insertSpaces: true,
								tabSize: 2,
								eol: content.includes("\r\n") ? "\r\n" : "\n",
							},
						}),
					);
				} else if (status === "removed") {
					content = removeJsoncProperty({
						content,
						objectPath: [harness.key],
						propertyName: entry.name,
						parseOptions,
					});
				}
				return {
					server: entry.name,
					status,
					...(operation === "install" ? { config: entry.config } : {}),
				};
			});
			const mode =
				previous?.mode ??
				(existing ? statSync(targetPath).mode & 0o600 : 0o600);
			const plan: McpConfigPlan = {
				harness: harness.id,
				path,
				targetPath,
				original,
				content,
				mode,
				changes,
			};
			const target: TargetPlans = previous ?? {
				original,
				content,
				mode,
				plans: [],
			};
			target.content = content;
			target.plans.push(plan);
			plansByTarget.set(targetPath, target);
			plans.push(plan);
		} catch (error) {
			if (!onError) throw error;
			onError(harness.id, error);
		}
	}

	for (const target of plansByTarget.values()) {
		for (const plan of target.plans) plan.content = target.content;
	}
	return plans;
}

export interface McpListEntry {
	harness: string;
	path: string;
	server?: string;
	target?: "orchestration" | "docs";
	profile?: string;
	error?: string;
}

/** The profile an orchestration entry points at; undefined for foreign entries. */
function orchestrationProfile(entry: unknown): string | undefined {
	if (!isOrchestrationEntry(entry) || !isRecord(entry)) return undefined;
	const args: unknown = entry.args;
	if (!Array.isArray(args)) return undefined;
	const profile: unknown = args[3];
	return typeof profile === "string" ? profile : undefined;
}

/**
 * Read-only listing of the c8ctl-managed MCP entries across harnesses.
 * With no `requested` names every supported harness is scanned (missing
 * config files are skipped); named harnesses are validated like install.
 * A corrupt config is reported in its own row instead of aborting the
 * listing. Foreign entries are never surfaced — they belong to the user,
 * not to c8ctl.
 */
export function listMcpEntries({
	requested,
}: {
	requested: readonly string[];
}): McpListEntry[] {
	const harnesses = buildHarnesses();
	const selected =
		requested.length > 0
			? resolveHarnessIds(requested).map((id) => requireHarness(harnesses, id))
			: harnesses;
	const entries: McpListEntry[] = [];
	for (const harness of selected) {
		const path = resolve(harness.path);
		let content: string | undefined;
		try {
			content = readOptionalFile(path);
		} catch {
			// An unreadable config (a directory, a permission error) is
			// reported in its own row, like malformed JSON — one broken
			// harness must not hide the healthy ones.
			entries.push({ harness: harness.id, path, error: "read error" });
			continue;
		}
		if (content === undefined) continue;
		const errors: ParseError[] = [];
		const config: unknown = parse(content, errors, {
			disallowComments: harness.id !== "vscode",
			allowTrailingComma: harness.id === "vscode",
		});
		const rawServers: unknown = isRecord(config)
			? config[harness.key]
			: undefined;
		if (errors.length > 0 || !isRecord(config)) {
			entries.push({ harness: harness.id, path, error: "parse error" });
			continue;
		}
		if (rawServers === undefined) continue;
		if (!isRecord(rawServers)) {
			entries.push({
				harness: harness.id,
				path,
				error: `'${harness.key}' is not an object`,
			});
			continue;
		}
		const servers = rawServers;
		for (const [name, entry] of Object.entries(servers)) {
			const profile = orchestrationProfile(entry);
			if (profile !== undefined) {
				entries.push({
					harness: harness.id,
					path,
					server: name,
					target: "orchestration",
					profile,
				});
			} else if (
				name === "camunda-docs" &&
				matchesServerConfig(entry, docsEntry(harness))
			) {
				entries.push({
					harness: harness.id,
					path,
					server: name,
					target: "docs",
				});
			}
		}
	}
	return entries;
}

export interface WriteMcpConfigOptions {
	/** Total time to wait for another c8ctl writer before failing. */
	lockTimeoutMs?: number;
	/** Delay between lock acquisition attempts. */
	lockRetryMs?: number;
}

/**
 * Take the per-target cross-process lock (`<target>.lock`), created
 * exclusively so exactly one c8ctl writer holds it at a time. Held from
 * snapshot validation through replacement in `writeMcpConfig`, a second
 * writer observes the first's replacement and no-ops only when it matches
 * the same planned final content; otherwise the stale-snapshot check rejects it.
 */
function acquireConfigLock(
	targetPath: string,
	timeoutMs: number,
	retryMs: number,
): string {
	const lockPath = `${targetPath}.lock`;
	const deadline = Date.now() + timeoutMs;
	const waitSlot = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		try {
			closeSync(openSync(lockPath, "wx", 0o600));
			return lockPath;
		} catch (error) {
			if (!(isRecord(error) && error.code === "EEXIST")) throw error;
			if (Date.now() >= deadline) {
				throw new Error(
					`Another c8ctl process is updating ${targetPath}. Retry shortly, or remove the stale lock ${lockPath} if that process crashed.`,
				);
			}
			Atomics.wait(waitSlot, 0, 0, retryMs);
		}
	}
}

export function writeMcpConfig(
	plan: McpConfigPlan,
	options?: WriteMcpConfigOptions,
): void {
	if (
		!plan.changes.some(
			(change) =>
				change.status === "installed" ||
				change.status === "updated" ||
				change.status === "removed",
		)
	)
		return;
	mkdirSync(dirname(plan.targetPath), { recursive: true });
	const lockPath = acquireConfigLock(
		plan.targetPath,
		options?.lockTimeoutMs ?? 5000,
		options?.lockRetryMs ?? 50,
	);
	try {
		const temp = `${plan.targetPath}.${randomUUID()}.tmp`;
		let fd: number | undefined;
		let created = false;
		try {
			fd = openSync(temp, "wx", 0o600);
			created = true;
			writeFileSync(fd, plan.content, "utf8");
			if (process.platform !== "win32") fchmodSync(fd, plan.mode);
			fsyncSync(fd);
			closeSync(fd);
			fd = undefined;
			const current = readOptionalFile(plan.targetPath);
			if (current === plan.content) return;
			if (current !== plan.original) {
				throw new Error(
					`MCP config changed during installation: ${plan.path}. Run the command again.`,
				);
			}
			renameSync(temp, plan.targetPath);
		} finally {
			if (fd !== undefined) closeSync(fd);
			if (created) rmSync(temp, { force: true });
		}
	} finally {
		rmSync(lockPath, { force: true });
	}
}
