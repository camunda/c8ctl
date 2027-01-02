/**
 * Acceptance scenarios (#1211): parse the Markdown scenario files under
 * `tests/scenarios/`, run their steps through the `c8()` subprocess helper,
 * and derive the coverage and the release checklist from them.
 *
 * The format is documented in `tests/scenarios/README.md`. This module only
 * depends on Node built-ins and the test helpers, so the coverage guard and
 * the checklist generator can use it without a cluster.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
	envVarsToProfile,
	type Profile,
	userLoginDir,
} from "../../src/core/index.ts";
import { c8WithOptions, DEFAULT_CLI_TIMEOUT } from "./cli.ts";

export const ROOT = resolve(import.meta.dirname, "../..");
export const SCENARIOS_DIR = join(ROOT, "tests", "scenarios");
const FIXTURES_DIR = join(ROOT, "tests", "fixtures");

// ─── Model ───────────────────────────────────────────────────────────────────

export type MatcherKind = "exact" | "contains" | "json" | "json-length";
export type Stream = "stdout" | "stderr";

export interface Expectation {
	kind: MatcherKind;
	stream: Stream;
	/** When true the text must NOT match (`expect not-contains`). */
	negate: boolean;
	text: string;
	line: number;
}

export interface Capture {
	name: string;
	/** `json:<path>` (dot path into stdout JSON) or `regex:<pattern>` (group 1). */
	source: "json" | "regex";
	expr: string;
	stream: Stream;
	line: number;
}

export interface Step {
	title: string;
	/** Line of the step heading in the scenario file (1-based). */
	line: number;
	manual: boolean;
	/** The shell-style command (`c8 …`), if the step has one. */
	command?: string;
	commandLine?: number;
	expectations: Expectation[];
	exitCode: number;
	captures: Capture[];
	/** Retry the step until it passes, for at most this many seconds. */
	retrySeconds: number;
	/** Free text of the step (what a person checks, for manual steps). */
	prose: string;
	/** Group heading (`## …`) the step belongs to. */
	group?: string;
}

export interface Scenario {
	/** Path relative to the repository root, with `/` separators. */
	file: string;
	title: string;
	intro: string;
	cluster: boolean;
	output: "text" | "json";
	env: Record<string, string>;
	fixtures: string[];
	/**
	 * Local git repositories built in the working directory before the
	 * first step (`git-repo:` lines), so a step can fetch from one with
	 * `{{cwdUrl}}/<name>` instead of the network.
	 */
	gitRepos: GitRepoFixture[];
	profiles: { name: string; baseUrl?: string }[];
	/** Stored user logins (`login: <profile> <user>`), one per profile. */
	logins: { profile: string; user: string }[];
	useProfile?: string;
	tenant?: string;
	/** Oldest Camunda minor version (e.g. `8.9`) the scenario runs on. */
	camunda?: string;
	steps: Step[];
}

/**
 * `git-repo: <name> <branch> <source>:<path>`: a repository `<name>` in the
 * working directory with one commit on `<branch>` that holds the directory
 * `<source>` (relative to the c8ctl repository root) at `<path>`.
 */
export interface GitRepoFixture {
	name: string;
	branch: string;
	source: string;
	path: string;
}

export class ScenarioSyntaxError extends Error {
	constructor(file: string, line: number, message: string) {
		super(`${file}:${line}: ${message}`);
		this.name = "ScenarioSyntaxError";
	}
}

/**
 * Why a scenario that needs Camunda `minimum` (e.g. `8.9`) is skipped on
 * the cluster `CAMUNDA_VERSION` names, or undefined when it runs. A
 * missing or unparsable version runs every scenario.
 */
export function camundaVersionSkip(
	minimum: string | undefined,
	version: string | undefined,
): string | undefined {
	if (minimum === undefined || version === undefined) return undefined;
	const parse = (v: string) => /^(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number);
	const want = parse(minimum);
	const have = parse(version);
	if (!want || !have) return undefined;
	const older = have[0] < want[0] || (have[0] === want[0] && have[1] < want[1]);
	return older
		? `needs Camunda ${minimum}+ (CAMUNDA_VERSION=${version})`
		: undefined;
}

// ─── Parsing ─────────────────────────────────────────────────────────────────

const STEP_HEADING = /^###\s+(.*)$/;
const GROUP_HEADING = /^##\s+(.*)$/;
const TITLE_HEADING = /^#\s+(.*)$/;
const FENCE = /^```(.*)$/;
const DIRECTIVE = /^(exit|capture|retry):\s*(.*)$/;

function parseFrontMatter(
	file: string,
	lines: string[],
): { meta: Map<string, { value: string; line: number }>; end: number } {
	const meta = new Map<string, { value: string; line: number }>();
	if (lines[0]?.trim() !== "---") return { meta, end: 0 };
	for (let i = 1; i < lines.length; i++) {
		const text = lines[i].trim();
		if (text === "---") return { meta, end: i + 1 };
		if (text === "" || text.startsWith("#")) continue;
		const m = /^([a-z-]+):\s*(.*)$/.exec(text);
		if (!m)
			throw new ScenarioSyntaxError(file, i + 1, `bad setup line: ${text}`);
		const key = m[1];
		const existing = meta.get(key);
		// `env:` and `profile:` may repeat; join them.
		meta.set(key, {
			value: existing ? `${existing.value}\n${m[2]}` : m[2],
			line: i + 1,
		});
	}
	throw new ScenarioSyntaxError(file, 1, "setup block (---) is not closed");
}

const KNOWN_SETUP = new Set([
	"cluster",
	"output",
	"env",
	"fixtures",
	"git-repo",
	"profile",
	"login",
	"use-profile",
	"tenant",
	"camunda",
]);

/** Parse one scenario file's text. `file` is used in messages only. */
/**
 * A git-repo path as a repository-relative, `/`-separated path without `.`
 * segments or a trailing separator, or `undefined` when it is absolute or
 * leaves its root (a `..` segment with either separator, a drive letter).
 */
export function normalizeRepoPath(path: string): string | undefined {
	if (/^[a-zA-Z]:/.test(path) || /^[/\\]/.test(path)) return undefined;
	const parts = path.split(/[/\\]+/).filter((p) => p !== "" && p !== ".");
	if (parts.length === 0 || parts.includes("..")) return undefined;
	return parts.join("/");
}

export function parseScenario(file: string, source: string): Scenario {
	const lines = source.replace(/\r\n/g, "\n").split("\n");
	const { meta, end } = parseFrontMatter(file, lines);
	for (const [key, { line }] of meta) {
		if (!KNOWN_SETUP.has(key)) {
			throw new ScenarioSyntaxError(file, line, `unknown setup key: ${key}`);
		}
	}
	const env: Record<string, string> = {};
	for (const entry of (meta.get("env")?.value ?? "").split(/\n/)) {
		if (entry.trim() === "") continue;
		const eq = entry.indexOf("=");
		if (eq <= 0) {
			throw new ScenarioSyntaxError(
				file,
				meta.get("env")?.line ?? 1,
				`env entry must be NAME=value: ${entry}`,
			);
		}
		env[entry.slice(0, eq).trim()] = entry.slice(eq + 1).trim();
	}
	const profiles = (meta.get("profile")?.value ?? "")
		.split("\n")
		.filter((p) => p.trim() !== "")
		.map((p) => {
			const [name, baseUrl] = p.trim().split(/\s+/);
			return baseUrl ? { name, baseUrl } : { name };
		});
	const login = meta.get("login");
	const logins = (login?.value ?? "")
		.split("\n")
		.filter((l) => l.trim() !== "")
		.map((l) => {
			const [profile, user, ...rest] = l.trim().split(/\s+/);
			if (
				user === undefined ||
				rest.length > 0 ||
				!profiles.some((p) => p.name === profile)
			) {
				throw new ScenarioSyntaxError(
					file,
					login?.line ?? 1,
					`login entry must be <profile> <user>, for a profile of this setup: ${l}`,
				);
			}
			return { profile, user };
		});
	const outputValue = meta.get("output")?.value ?? "text";
	if (outputValue !== "text" && outputValue !== "json") {
		throw new ScenarioSyntaxError(
			file,
			meta.get("output")?.line ?? 1,
			`output must be text or json, not ${outputValue}`,
		);
	}

	const camunda = meta.get("camunda");
	if (camunda && !/^\d+\.\d+$/.test(camunda.value)) {
		throw new ScenarioSyntaxError(
			file,
			camunda.line,
			`camunda must be a minor version such as 8.9, not ${camunda.value}`,
		);
	}

	const gitRepos: GitRepoFixture[] = [];
	const gitRepo = meta.get("git-repo");
	for (const entry of (gitRepo?.value ?? "").split("\n")) {
		if (entry.trim() === "") continue;
		const m = /^(\S+)\s+(\S+)\s+([^\s:]+):(\S+)$/.exec(entry.trim());
		const source = m ? normalizeRepoPath(m[3]) : undefined;
		const dest = m ? normalizeRepoPath(m[4]) : undefined;
		if (
			!m ||
			/[/\\]/.test(m[1]) ||
			m[1].startsWith(".") ||
			source === undefined ||
			dest === undefined
		) {
			throw new ScenarioSyntaxError(
				file,
				gitRepo?.line ?? 1,
				`git-repo entry must be <name> <branch> <source>:<path>: ${entry}`,
			);
		}
		gitRepos.push({ name: m[1], branch: m[2], source, path: dest });
	}

	const scenario: Scenario = {
		file,
		title: file,
		intro: "",
		cluster: meta.get("cluster")?.value === "true",
		output: outputValue,
		env,
		fixtures: (meta.get("fixtures")?.value ?? "")
			.split(/[\s,]+/)
			.filter((f) => f !== ""),
		gitRepos,
		profiles,
		logins,
		useProfile: meta.get("use-profile")?.value,
		tenant: meta.get("tenant")?.value,
		...(camunda && { camunda: camunda.value }),
		steps: [],
	};

	let step: Step | undefined;
	let group: string | undefined;
	const introLines: string[] = [];
	const prose: string[] = [];
	const finishStep = () => {
		if (!step) return;
		step.prose = prose.join("\n").trim();
		prose.length = 0;
		if (!step.manual && step.command === undefined) {
			throw new ScenarioSyntaxError(
				file,
				step.line,
				`step "${step.title}" has no \`\`\`sh command block (mark it "manual:" if a person runs it)`,
			);
		}
		if (!step.manual && step.expectations.length === 0 && step.exitCode === 0) {
			// An exit code alone is a valid check; nothing else to verify.
		}
		scenario.steps.push(step);
		step = undefined;
	};

	for (let i = end; i < lines.length; i++) {
		const text = lines[i];
		const lineNo = i + 1;
		const fence = FENCE.exec(text);
		if (fence) {
			const info = fence[1].trim();
			const body: string[] = [];
			let j = i + 1;
			while (j < lines.length && !/^```\s*$/.test(lines[j])) {
				body.push(lines[j]);
				j++;
			}
			if (j >= lines.length) {
				throw new ScenarioSyntaxError(file, lineNo, "code block is not closed");
			}
			const content = body.join("\n");
			i = j;
			if (!step) {
				introLines.push(text, ...body, "```");
				continue;
			}
			const words = info.split(/\s+/).filter((w) => w !== "");
			if (words[0] === "sh") {
				const cmd = body
					.map((l) => l.trim())
					.filter((l) => l !== "" && !l.startsWith("#"));
				if (cmd.length !== 1) {
					throw new ScenarioSyntaxError(
						file,
						lineNo,
						"a ```sh block holds exactly one command",
					);
				}
				if (step.command !== undefined) {
					throw new ScenarioSyntaxError(
						file,
						lineNo,
						"a step has one ```sh block; split it into two steps",
					);
				}
				step.command = cmd[0];
				step.commandLine = lineNo + 1;
			} else if (words[0] === "expect") {
				let kind: MatcherKind = "contains";
				let stream: Stream = "stdout";
				let negate = false;
				for (const w of words.slice(1)) {
					if (
						w === "exact" ||
						w === "contains" ||
						w === "json" ||
						w === "json-length"
					)
						kind = w;
					else if (w === "not-contains") {
						kind = "contains";
						negate = true;
					} else if (w === "stdout" || w === "stderr") stream = w;
					else {
						throw new ScenarioSyntaxError(
							file,
							lineNo,
							`unknown expect option: ${w} (use exact, contains, not-contains, json, json-length, stdout, stderr)`,
						);
					}
				}
				if (kind === "json-length" && !/^\d+$/.test(content.trim())) {
					throw new ScenarioSyntaxError(
						file,
						lineNo,
						"an ```expect json-length block holds one non-negative integer",
					);
				}
				step.expectations.push({
					kind,
					stream,
					negate,
					text: content,
					line: lineNo + 1,
				});
			} else {
				prose.push(text, ...body, "```");
			}
			continue;
		}
		const title = TITLE_HEADING.exec(text);
		if (title && scenario.title === file && !step) {
			scenario.title = title[1].trim();
			continue;
		}
		const groupHeading = GROUP_HEADING.exec(text);
		if (groupHeading) {
			finishStep();
			group = groupHeading[1].trim();
			continue;
		}
		const stepHeading = STEP_HEADING.exec(text);
		if (stepHeading) {
			finishStep();
			const raw = stepHeading[1].trim();
			const manual = /^manual:\s*/i.test(raw);
			step = {
				title: raw.replace(/^manual:\s*/i, ""),
				line: lineNo,
				manual,
				expectations: [],
				exitCode: 0,
				captures: [],
				retrySeconds: 0,
				prose: "",
				...(group !== undefined && { group }),
			};
			continue;
		}
		const directive = step && !step.manual ? DIRECTIVE.exec(text.trim()) : null;
		if (step && directive) {
			const [, key, value] = directive;
			if (key === "exit") {
				if (!/^\d+$/.test(value)) {
					throw new ScenarioSyntaxError(
						file,
						lineNo,
						`exit must be a number: ${value}`,
					);
				}
				step.exitCode = Number(value);
			} else if (key === "retry") {
				const m = /^(\d+)s?$/.exec(value);
				if (!m) {
					throw new ScenarioSyntaxError(
						file,
						lineNo,
						`retry must be seconds, e.g. 30s: ${value}`,
					);
				}
				step.retrySeconds = Number(m[1]);
			} else {
				// capture: name = json:path | regex:pattern [stderr]
				const m =
					/^([A-Za-z_][\w-]*)\s*=\s*(json|regex):(.*?)(?:\s+from\s+(stdout|stderr))?$/.exec(
						value,
					);
				if (!m) {
					throw new ScenarioSyntaxError(
						file,
						lineNo,
						`capture must be "name = json:path" or "name = regex:pattern" (optionally "from stderr"): ${value}`,
					);
				}
				step.captures.push({
					name: m[1],
					source: m[2] === "json" ? "json" : "regex",
					expr: m[3].trim().replace(/^`|`$/g, ""),
					stream: m[4] === "stderr" ? "stderr" : "stdout",
					line: lineNo,
				});
			}
			continue;
		}
		if (step) prose.push(text);
		else introLines.push(text);
	}
	finishStep();
	scenario.intro = introLines.join("\n").trim();
	if (scenario.steps.length === 0) {
		throw new ScenarioSyntaxError(
			file,
			1,
			"a scenario needs at least one ### step",
		);
	}
	return scenario;
}

// ─── Discovery ───────────────────────────────────────────────────────────────

/** Every scenario file, relative to the repository root, sorted. */
export function allScenarioFiles(): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (
				entry.name.endsWith(".md") &&
				full !== join(SCENARIOS_DIR, "README.md")
			) {
				out.push(toRepoPath(full));
			}
		}
	};
	walk(SCENARIOS_DIR);
	return out.sort();
}

export function toRepoPath(path: string): string {
	return relative(ROOT, resolve(ROOT, path)).split(sep).join("/");
}

/** Convert a glob (`*`, `**`, `?`) into a RegExp over `/`-separated paths. */
export function globToRegExp(glob: string): RegExp {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i];
		if (ch === "*" && glob[i + 1] === "*") {
			i++;
			if (glob[i + 1] === "/") {
				// `**/`: zero or more whole directory segments.
				re += "(?:[^/]+/)*";
				i++;
			} else re += ".*";
		} else if (ch === "*") re += "[^/]*";
		else if (ch === "?") re += "[^/]";
		else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${re}$`);
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Resolve runner arguments (files, directories or globs, relative to `cwd`
 * or the repository root) to scenario files. Throws on an argument that
 * matches nothing, so a typo never runs zero scenarios silently.
 */
export function selectScenarioFiles(
	args: readonly string[],
	cwd: string,
): string[] {
	const all = allScenarioFiles();
	if (args.length === 0) return all;
	const selected = new Set<string>();
	for (const arg of args) {
		const candidates = [toRepoPath(resolve(cwd, arg)), toRepoPath(arg)];
		const matches = all.filter((file) =>
			candidates.some((c) => {
				if (/[*?]/.test(c)) return globToRegExp(c).test(file);
				// A file matches exactly; a directory selects the files under
				// it. Never a prefix or substring of a file name.
				return (
					file === c || (isDirectory(join(ROOT, c)) && file.startsWith(`${c}/`))
				);
			}),
		);
		if (matches.length === 0) {
			throw new Error(
				`No scenario matches ${arg} (scenarios live in tests/scenarios/)`,
			);
		}
		for (const m of matches) selected.add(m);
	}
	return [...selected].sort();
}

// ─── Commands ────────────────────────────────────────────────────────────────

export interface ParsedCommand {
	env: Record<string, string>;
	/** Arguments after `c8`/`c8ctl`. */
	args: string[];
}

/** Split a command line like a POSIX shell would (quotes, backslashes). */
export function shellSplit(line: string): string[] {
	const out: string[] = [];
	let cur = "";
	let has = false;
	let quote: '"' | "'" | null = null;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (quote) {
			if (ch === quote) quote = null;
			else if (
				ch === "\\" &&
				quote === '"' &&
				i + 1 < line.length &&
				'$`"\\\n'.includes(line[i + 1])
			)
				cur += line[++i];
			else cur += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			has = true;
		} else if (ch === "\\" && i + 1 < line.length) {
			cur += line[++i];
			has = true;
		} else if (/\s/.test(ch)) {
			if (has || cur !== "") out.push(cur);
			cur = "";
			has = false;
		} else {
			cur += ch;
		}
	}
	if (quote) throw new Error(`unclosed ${quote} in: ${line}`);
	if (has || cur !== "") out.push(cur);
	return out;
}

/** Parse `[NAME=value …] c8|c8ctl args…`. */
export function parseCommand(line: string): ParsedCommand {
	const words = shellSplit(line);
	const env: Record<string, string> = {};
	let i = 0;
	while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) {
		const eq = words[i].indexOf("=");
		env[words[i].slice(0, eq)] = words[i].slice(eq + 1);
		i++;
	}
	if (words[i] !== "c8" && words[i] !== "c8ctl") {
		throw new Error(`a scenario command starts with c8 or c8ctl: ${line}`);
	}
	return { env, args: words.slice(i + 1) };
}

// ─── Placeholders and matching ───────────────────────────────────────────────

const PLACEHOLDER = /\{\{\s*([A-Za-z_*][\w-]*)?\s*\}\}/g;

/** Replace `{{name}}` with captured values; `{{*}}` is kept for matching. */
export function substitute(
	text: string,
	vars: Readonly<Record<string, string>>,
	where: string,
): string {
	return text.replace(PLACEHOLDER, (whole, name: string | undefined) => {
		if (name === undefined || name === "*") return whole;
		if (!Object.hasOwn(vars, name)) {
			throw new Error(
				`${where}: placeholder {{${name}}} has no value (capture it in an earlier step)`,
			);
		}
		return vars[name];
	});
}

function normalize(text: string): string {
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((l) => l.replace(/\s+$/, ""))
		.join("\n")
		.trim();
}

/** Text pattern where `{{*}}` matches any run of characters. */
function wildcardRegExp(text: string, anchored: boolean): RegExp {
	const parts = text.split(/\{\{\s*\*\s*\}\}/);
	const body = parts
		.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("[\\s\\S]*?");
	return new RegExp(anchored ? `^${body}$` : body);
}

function jsonSubset(expected: unknown, actual: unknown): boolean {
	if (typeof expected === "string") {
		// The output type must match exactly: "1" never matches 1 or true.
		return (
			typeof actual === "string" && wildcardRegExp(expected, true).test(actual)
		);
	}
	if (Array.isArray(expected)) {
		return (
			Array.isArray(actual) &&
			expected.every((e) => actual.some((a) => jsonSubset(e, a)))
		);
	}
	if (expected !== null && typeof expected === "object") {
		if (
			actual === null ||
			typeof actual !== "object" ||
			Array.isArray(actual)
		) {
			return false;
		}
		const act = new Map(Object.entries(actual));
		return Object.entries(expected).every(
			([k, v]) => act.has(k) && jsonSubset(v, act.get(k)),
		);
	}
	return expected === actual;
}

/**
 * Parse command output as JSON, strictly: the whole text must be one JSON
 * value, or every non-empty line must be one (JSON lines; the last is
 * returned). Text output with a JSON-looking line in it is not JSON, so a
 * `json` expectation cannot pass on a text-mode regression.
 */
export function parseJsonOutput(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		const lines = text
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l !== "");
		if (lines.length === 0) throw new Error("output is empty, not JSON");
		let last: unknown;
		for (const line of lines) {
			try {
				last = JSON.parse(line);
			} catch {
				throw new Error(`output is not JSON: ${line}`);
			}
		}
		return last;
	}
}

export function matches(
	exp: Expectation,
	expectedText: string,
	actual: string,
): boolean {
	let ok: boolean;
	if (exp.kind === "json-length") {
		const want = expectedText.trim();
		if (!/^\d+$/.test(want)) {
			throw new Error(`expected length is not a non-negative integer: ${want}`);
		}
		try {
			const value = parseJsonOutput(actual);
			ok = Array.isArray(value) && value.length === Number(want);
		} catch {
			ok = false;
		}
	} else if (exp.kind === "json") {
		let parsedExpected: unknown;
		try {
			parsedExpected = JSON.parse(expectedText);
		} catch (e) {
			throw new Error(`expected JSON block is not valid JSON: ${String(e)}`);
		}
		try {
			ok = jsonSubset(parsedExpected, parseJsonOutput(actual));
		} catch {
			ok = false;
		}
	} else {
		ok = wildcardRegExp(normalize(expectedText), exp.kind === "exact").test(
			normalize(actual),
		);
	}
	return exp.negate ? !ok : ok;
}

function jsonPath(value: unknown, path: string): unknown {
	let cur = value;
	for (const part of path.split(".").filter((p) => p !== "")) {
		if (cur === null || typeof cur !== "object") return undefined;
		cur = new Map(Object.entries(cur)).get(part);
	}
	return cur;
}

// ─── Running ─────────────────────────────────────────────────────────────────

export interface RunContext {
	scenario: Scenario;
	vars: Record<string, string>;
	env: Record<string, string>;
	cwd: string;
}

/**
 * Variables that carry or select credentials. When a scenario sets any of
 * them in its `env:`, it replaces the cluster credentials as a whole: the
 * runner's username and password are then not passed on, so a scenario's
 * override never falls back to them.
 */
export const CREDENTIAL_ENV =
	/^(?:CAMUNDA_(?:USERNAME|PASSWORD|BASIC_AUTH_USERNAME|BASIC_AUTH_PASSWORD|CLIENT_ID|CLIENT_SECRET|AUTH_STRATEGY|OAUTH_URL|TOKEN_AUDIENCE|TOKEN_SCOPE|OAUTH_SCOPE|CONSOLE_CLIENT_ID|CONSOLE_CLIENT_SECRET)|ZEEBE_CLIENT_ID|ZEEBE_CLIENT_SECRET)$/i;

/**
 * The profile fields (Basic auth, OAuth, auth strategy) that the credential
 * variables of a scenario's env select, aliases resolved the way the CLI
 * resolves them. Only the given env is read, never the parent process.
 */
export function profileCredentials(
	env: Readonly<Record<string, string>>,
): Partial<Profile> {
	const vars = Object.fromEntries(
		Object.entries(env).filter(([k]) => CREDENTIAL_ENV.test(k)),
	);
	const {
		name: _name,
		baseUrl: _baseUrl,
		...auth
	} = envVarsToProfile("", vars);
	return auth;
}

export interface ClusterSettings {
	baseUrl: string;
	/** Basic-auth credentials of the disposable test cluster, if any. */
	username?: string;
	password?: string;
}

/**
 * Build a `git-repo:` fixture: one commit on `repo.branch`, made with a
 * fixed identity and no user or system git config, so it does not depend
 * on the developer's or the runner's settings.
 */
function buildGitRepo(cwd: string, repo: GitRepoFixture): void {
	const dir = join(cwd, repo.name);
	const target = join(dir, ...repo.path.split("/"));
	mkdirSync(dirname(target), { recursive: true });
	cpSync(join(ROOT, ...repo.source.split("/")), target, { recursive: true });
	const env = {
		PATH: process.env.PATH ?? "",
		...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
		HOME: cwd,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: join(cwd, ".no-gitconfig"),
		GIT_AUTHOR_NAME: "c8ctl scenario",
		GIT_AUTHOR_EMAIL: "scenario@example.com",
		GIT_COMMITTER_NAME: "c8ctl scenario",
		GIT_COMMITTER_EMAIL: "scenario@example.com",
	};
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: dir, env, stdio: "pipe" });
	git("init", "-q");
	git("checkout", "-q", "-b", repo.branch);
	git("add", "-A");
	git("commit", "-q", "--no-gpg-sign", "-m", "scenario fixture");
}

/** The profile id, and so the login key, of a scenario profile with a login. */
const loginKey = (profile: string) => `scenario-${profile}`;

/**
 * Store a login as `c8 auth login` does, for display only: its access token
 * is expired and its URLs do not exist, so no request can use it.
 */
function storeLogin(
	dataDir: string,
	login: { profile: string; user: string },
	baseUrl: string,
): void {
	const key = loginKey(login.profile);
	const issuer = "https://idp.example.com";
	const dir = userLoginDir(dataDir);
	// The login client refuses files that other users can change.
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(
		join(dir, `${createHash("sha256").update(key).digest("hex")}.json`),
		JSON.stringify({
			version: 1,
			key,
			url: baseUrl.replace(/\/v2\/?$/, ""),
			issuer,
			clientId: "c8ctl",
			requestParameters: {},
			authorizationEndpoint: `${issuer}/authorize`,
			tokenEndpoint: `${issuer}/token`,
			acceptedAudiences: [],
			allowHttp: false,
			identity: { issuer, subject: login.user, username: login.user },
			tokens: { accessToken: "scenario-access-token", expiresAt: 0 },
		}),
		{ mode: 0o600 },
	);
}

/**
 * Prepare a scenario's isolated environment: a fresh data dir (session,
 * profiles), a working directory with its fixtures, and the env.
 */
export function prepareScenario(
	scenario: Scenario,
	cluster: ClusterSettings | undefined,
): RunContext {
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-scenario-data-"));
	const cwd = mkdtempSync(join(tmpdir(), "c8ctl-scenario-cwd-"));
	const home = mkdtempSync(join(tmpdir(), "c8ctl-scenario-home-"));
	for (const fixture of scenario.fixtures) {
		cpSync(join(FIXTURES_DIR, fixture), join(cwd, fixture), {
			recursive: true,
		});
	}
	for (const repo of scenario.gitRepos) buildGitRepo(cwd, repo);
	const useCluster = cluster !== undefined && scenario.cluster;
	// Credentials reach only the gated, disposable test cluster, and only
	// when the scenario does not bring its own.
	const ownCredentials = Object.keys(scenario.env).some((k) =>
		CREDENTIAL_ENV.test(k),
	);
	const user = useCluster && !ownCredentials ? cluster.username : undefined;
	const password = useCluster && !ownCredentials ? cluster.password : undefined;
	// Built from an empty base (see runStep's isolatedEnv): nothing from the
	// parent process reaches a scenario command, only what is set here.
	const env: Record<string, string> = {
		// A temp home and config dirs, so nothing is read from (or written
		// to) the developer's profiles, Modeler connections, MCP configs or
		// plugins.
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_DATA_HOME: join(home, ".local", "share"),
		XDG_CACHE_HOME: join(home, ".cache"),
		APPDATA: join(home, "AppData", "Roaming"),
		LOCALAPPDATA: join(home, "AppData", "Local"),
		C8CTL_DATA_DIR: dataDir,
		// Non-cluster scenarios get an unreachable dummy URL, never localhost.
		CAMUNDA_BASE_URL: useCluster ? cluster.baseUrl : "http://test-cluster/v2",
		...(user !== undefined && { CAMUNDA_USERNAME: user }),
		...(password !== undefined && { CAMUNDA_PASSWORD: password }),
		...scenario.env,
	};
	const baseUrl = env.CAMUNDA_BASE_URL;
	// A profile on the default URL carries the final credentials (the
	// cluster's, or the scenario's own, aliases and OAuth settings
	// included): the CLI ignores credential env vars once a profile is
	// selected. They are resolved from the scenario-local env only.
	// Resolved only when a profile inherits the default URL, so invalid
	// auth settings do not block scenarios that never use them.
	const inherits = scenario.profiles.some((p) => !p.baseUrl);
	const profileAuth = inherits ? profileCredentials(env) : undefined;
	if (scenario.profiles.length > 0) {
		writeFileSync(
			join(dataDir, "profiles.json"),
			JSON.stringify({
				profiles: scenario.profiles.map((p) => ({
					name: p.name,
					baseUrl: p.baseUrl ?? baseUrl,
					...(!p.baseUrl && profileAuth),
					...(scenario.logins.some((l) => l.profile === p.name) && {
						id: loginKey(p.name),
					}),
				})),
			}),
		);
	}
	for (const login of scenario.logins) {
		const profile = scenario.profiles.find((p) => p.name === login.profile);
		storeLogin(dataDir, login, profile?.baseUrl ?? baseUrl);
	}
	writeFileSync(
		join(dataDir, "session.json"),
		JSON.stringify({
			outputMode: scenario.output,
			...(scenario.useProfile && { activeProfile: scenario.useProfile }),
			...(scenario.tenant && { activeTenant: scenario.tenant }),
		}),
	);
	// Built-in: the working directory as an absolute file:// URL (portable,
	// unlike a relative file://./x URL, which Windows resolves wrongly).
	return {
		scenario,
		vars: { cwdUrl: pathToFileURL(cwd).href },
		env,
		cwd,
	};
}

export interface StepOutcome {
	ok: boolean;
	/** The failure report (empty when ok). */
	report: string;
}

function indent(text: string): string {
	const t = text === "" ? "(empty)" : text.replace(/\s+$/, "");
	return t
		.split("\n")
		.map((l) => `    ${l}`)
		.join("\n");
}

/**
 * The env of one command: the scenario env with the command's inline
 * assignments on top. Inline credentials replace the credentials as a whole
 * (as a scenario's `env:` does), so none of the scenario's or cluster's
 * credential variables are passed on next to them.
 */
export function stepEnv(
	base: Readonly<Record<string, string>>,
	inline: Readonly<Record<string, string>>,
): Record<string, string> {
	const own = Object.keys(inline).some((k) => CREDENTIAL_ENV.test(k));
	const kept = Object.fromEntries(
		Object.entries(base).filter(([k]) => !own || !CREDENTIAL_ENV.test(k)),
	);
	return { ...kept, ...inline };
}

/** Pause between attempts of a retried step. */
export const RETRY_INTERVAL_MS = 1000;

/**
 * Retry `attempt` until `done` or until `budgetMs` after `startedAt`. The
 * budget bounds the total, the attempts and the pauses between them
 * included: no attempt starts once the remaining time cannot cover the
 * pause before it. Returns the last attempt's result.
 */
export async function retryWithin<T>(
	attempt: () => Promise<T>,
	done: (result: T) => boolean,
	first: T,
	budgetMs: number,
	startedAt: number,
	intervalMs = RETRY_INTERVAL_MS,
	now: () => number = Date.now,
	sleep: (ms: number) => Promise<void> = (ms) =>
		new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
	const deadline = startedAt + budgetMs;
	let last = first;
	while (!done(last) && now() + intervalMs < deadline) {
		await sleep(intervalMs);
		// A pause that resumes late must not start an attempt past the budget.
		if (now() >= deadline) break;
		last = await attempt();
	}
	return last;
}

/**
 * Run one automated step. Captured values are added to `ctx.vars`. On a
 * mismatch the outcome carries a report with the command, the expected and
 * actual output, and the scenario file and line.
 */
export async function runStep(
	ctx: RunContext,
	step: Step,
): Promise<StepOutcome> {
	const { file } = ctx.scenario;
	const where = `${file}:${step.commandLine ?? step.line}`;
	const commandText = substitute(step.command ?? "", ctx.vars, where);
	const { env, args } = parseCommand(commandText);
	const startedAt = Date.now();
	const deadline =
		step.retrySeconds > 0 ? startedAt + step.retrySeconds * 1000 : 0;
	const attempt = async () => {
		const result = await c8WithOptions(
			{
				env: stepEnv(ctx.env, env),
				cwd: ctx.cwd,
				isolatedEnv: true,
				// A retried step never runs past its deadline.
				...(deadline > 0 && {
					timeout: Math.max(
						1,
						Math.min(DEFAULT_CLI_TIMEOUT, deadline - Date.now()),
					),
				}),
			},
			...args,
		);
		const problems: string[] = [];
		if (result.timedOut) {
			problems.push("  timed out: the command was stopped by the step timeout");
		}
		if (result.status !== step.exitCode) {
			problems.push(
				`  exit code: expected ${step.exitCode}, got ${result.status}`,
			);
		}
		for (const exp of step.expectations) {
			const expected = substitute(exp.text, ctx.vars, `${file}:${exp.line}`);
			if (!matches(exp, expected, result[exp.stream])) {
				const label = `${exp.negate ? "not-" : ""}${exp.kind}, ${exp.stream}`;
				problems.push(
					`  expected (${label}) at ${file}:${exp.line}:\n${indent(expected)}`,
				);
			}
		}
		const captured: Record<string, string> = {};
		if (problems.length === 0) {
			for (const cap of step.captures) {
				const text = result[cap.stream];
				let value: unknown;
				if (cap.source === "regex") {
					value = new RegExp(cap.expr).exec(text)?.[1];
				} else {
					try {
						value = jsonPath(parseJsonOutput(text), cap.expr);
					} catch {
						value = undefined;
					}
				}
				if (
					value === undefined ||
					value === null ||
					typeof value === "object"
				) {
					problems.push(
						`  capture {{${cap.name}}} at ${file}:${cap.line}: ${cap.source}:${cap.expr} found no value in ${cap.stream}`,
					);
				} else {
					captured[cap.name] = String(value);
				}
			}
		}
		return { result, problems, captured };
	};

	let last = await attempt();
	if (last.problems.length > 0 && step.retrySeconds > 0) {
		last = await retryWithin(
			attempt,
			(a) => a.problems.length === 0,
			last,
			step.retrySeconds * 1000,
			startedAt,
		);
	}
	if (last.problems.length === 0) {
		Object.assign(ctx.vars, last.captured);
		return { ok: true, report: "" };
	}
	const report = [
		`Scenario step failed: ${file}:${step.line} — ${step.title}`,
		`  command (${where}): ${commandText}`,
		...last.problems,
		`  actual exit code: ${last.result.status}`,
		`  actual stdout:\n${indent(last.result.stdout)}`,
		`  actual stderr:\n${indent(last.result.stderr)}`,
	].join("\n");
	return { ok: false, report };
}

// ─── Checklist ───────────────────────────────────────────────────────────────

function mdInline(text: string): string {
	const ticks = text.includes("`") ? "``" : "`";
	const pad = ticks === "``" ? " " : "";
	return `${ticks}${pad}${text}${pad}${ticks}`;
}

/** The checklist wording for a step's expectations. */
function describeExpectations(step: Step): string[] {
	return step.expectations.map((e) => {
		const t = e.text
			.replace(/\{\{\s*\*\s*\}\}/g, "…")
			.replace(/\s*\n\s*/g, " ")
			.trim();
		const stream = e.stream === "stderr" ? "stderr " : "";
		if (t === "" && e.kind === "exact" && !e.negate) {
			return `${stream === "" ? "stdout" : "stderr"} is empty`;
		}
		const label = e.negate
			? "does not contain"
			: e.kind === "json-length"
				? "JSON array length is"
				: e.kind === "json"
					? "JSON includes"
					: e.kind === "exact"
						? "prints exactly"
						: "prints";
		return `${stream}${label} ${mdInline(t)}`;
	});
}

/** One Markdown checklist covering every scenario, for a release test plan. */
export function renderChecklist(scenarios: readonly Scenario[]): string {
	const out: string[] = [
		"# c8ctl acceptance test plan",
		"",
		"Generated from `tests/scenarios/` by `npm run test-plan`. Automated steps run in CI (`npm run test:scenarios`); tick them from the CI run. `manual` steps are checked by a person.",
		"",
	];
	for (const s of scenarios) {
		out.push(`## ${s.title}`, "", `Source: \`${s.file}\``);
		const setup: string[] = [];
		if (s.cluster) setup.push("needs a cluster");
		if (s.camunda) setup.push(`Camunda ${s.camunda}+`);
		if (s.fixtures.length > 0) setup.push(`fixtures: ${s.fixtures.join(", ")}`);
		for (const r of s.gitRepos) {
			setup.push(`git repo: ${r.name} (${r.branch}, ${r.source})`);
		}
		if (s.profiles.length > 0) {
			setup.push(`profiles: ${s.profiles.map((p) => p.name).join(", ")}`);
		}
		for (const l of s.logins) {
			setup.push(`login: ${l.user} (profile ${l.profile})`);
		}
		if (s.useProfile) setup.push(`active profile: ${s.useProfile}`);
		if (s.tenant) setup.push(`tenant: ${s.tenant}`);
		for (const [k, v] of Object.entries(s.env)) setup.push(`${k}=${v}`);
		if (setup.length > 0) out.push(`Setup: ${setup.join("; ")}`);
		const intro = s.intro.split(/\n\s*\n/)[0]?.trim();
		if (intro) out.push("", intro);
		out.push("");
		let group: string | undefined;
		for (const step of s.steps) {
			if (step.group !== group) {
				group = step.group;
				if (group) {
					if (out.at(-1) !== "") out.push("");
					out.push(`**${group}**`, "");
				}
			}
			if (step.manual) {
				const cmd = step.command ? ` Run ${mdInline(step.command)}.` : "";
				const check = step.prose.replace(/\s*\n\s*/g, " ").trim();
				const expects = describeExpectations(step);
				const expected =
					expects.length > 0 ? ` Expected: ${expects.join("; ")}.` : "";
				out.push(
					`- [ ] (manual) ${step.title}.${cmd} ${check}${expected}`.trimEnd(),
				);
				continue;
			}
			const expects = describeExpectations(step);
			expects.push(`exits ${step.exitCode}`);
			out.push(
				`- [ ] ${step.title}: ${mdInline(step.command ?? "")} — ${expects.join("; ")}`,
			);
		}
		out.push("");
	}
	return `${out.join("\n").trimEnd()}\n`;
}
