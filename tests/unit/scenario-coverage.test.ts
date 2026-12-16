/**
 * Coverage guard for the acceptance scenarios.
 *
 * Every curated `verb:resource` in COMMAND_REGISTRY, and every flag of it
 * except the global ones, must be exercised by at least one scenario in
 * tests/scenarios/, or be listed in tests/scenarios/coverage-allowlist/<command>.json.
 * The allow-list may only shrink: an entry that a scenario now covers (or
 * that no longer exists in the registry) fails the guard until it is removed.
 */

import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	coverageBase,
	requiredCoverage,
	scenarioCoverage,
} from "../utils/scenario-coverage.ts";
import {
	allScenarioFiles,
	parseScenario,
	ROOT,
	SCENARIOS_DIR,
} from "../utils/scenarios.ts";

const ALLOWLIST_DIR = join(SCENARIOS_DIR, "coverage-allowlist");
const ALLOWLIST_REL = "tests/scenarios/coverage-allowlist";
/** The older single-file allow-list, still read from a base from before the per-command split. */
const LEGACY_ALLOWLIST_REL = "tests/scenarios/coverage-allowlist.json";

/** The allow-list file an entry belongs in: its command, `:` as `-`. */
function groupOf(entry: string): string {
	return `${entry.split(" ")[0].replace(":", "-")}.json`;
}

function parseList(text: string, name: string): string[] {
	const parsed: unknown = JSON.parse(text);
	assert.ok(
		Array.isArray(parsed) && parsed.every((e) => typeof e === "string"),
		`${name} must be a JSON array of strings`,
	);
	return parsed;
}

/** Every allow-list file under coverage-allowlist/, by file name. */
function loadAllowListFiles(): Map<string, string[]> {
	const files = new Map<string, string[]>();
	if (!existsSync(ALLOWLIST_DIR)) return files;
	for (const name of readdirSync(ALLOWLIST_DIR).sort()) {
		assert.ok(
			name.endsWith(".json"),
			`${ALLOWLIST_REL}/${name} is not a .json allow-list file`,
		);
		files.set(
			name,
			parseList(
				readFileSync(join(ALLOWLIST_DIR, name), "utf8"),
				`${ALLOWLIST_REL}/${name}`,
			),
		);
	}
	return files;
}

/**
 * The allow-list on the base branch: `[]` when the base has no allow-list
 * yet, `undefined` only when (outside CI) no base ref is available. See
 * `coverageBase`: in every CI run mode a missing base ref is an error, so a
 * shallow checkout cannot silently skip the guard. Reads the per-group
 * directory, or the legacy single file on a base from before the split.
 */
function baseAllowList(): string[] | undefined {
	const { ref: base, required } = coverageBase(process.env);
	const git = (args: string[]) =>
		execFileSync("git", args, {
			cwd: ROOT,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
	const found = resolveBaseAllowList(git, base);
	assert.ok(
		found !== undefined || !required,
		`base ref origin/${base} is not available; fetch it before running the unit tests`,
	);
	return found;
}

/**
 * Reads the allow-list from the first of `origin/<base>`, `<base>` that
 * resolves. A resolved base with neither the directory nor the single file
 * has an empty allow-list (every entry was removed), so the no-growth check
 * still runs. `undefined` only when no base ref resolves.
 */
function resolveBaseAllowList(
	git: (args: string[]) => string,
	base: string,
): string[] | undefined {
	for (const ref of [`origin/${base}`, base]) {
		try {
			git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
		} catch {
			continue;
		}
		let listing: string | undefined;
		try {
			listing = git(["ls-tree", "--name-only", `${ref}:${ALLOWLIST_REL}`]);
		} catch {
			listing = undefined;
		}
		if (listing !== undefined) {
			return listing
				.split("\n")
				.filter((n) => n.endsWith(".json"))
				.flatMap((n) =>
					parseList(
						git(["show", `${ref}:${ALLOWLIST_REL}/${n}`]),
						`${ref} ${n}`,
					),
				);
		}
		try {
			return parseList(
				git(["show", `${ref}:${LEGACY_ALLOWLIST_REL}`]),
				`${ref} allow-list`,
			);
		} catch {
			return []; // the base has no allow-list: every entry was removed
		}
	}
	return undefined;
}

describe("acceptance scenario coverage", () => {
	const scenarios = allScenarioFiles().map((file) =>
		parseScenario(file, readFileSync(join(ROOT, file), "utf8")),
	);
	const required = requiredCoverage();
	const covered = scenarioCoverage(scenarios);
	const allowListFiles = loadAllowListFiles();
	const allowList = [...allowListFiles.values()].flat();

	test("every scenario file parses", () => {
		assert.ok(scenarios.length > 0, "no scenarios found in tests/scenarios/");
	});

	test("every curated command and flag is exercised by a scenario or allow-listed", () => {
		const allowed = new Set(allowList);
		const missing = required.filter((e) => !covered.has(e) && !allowed.has(e));
		assert.deepStrictEqual(
			missing,
			[],
			`These commands/flags have no scenario. Add a scenario under tests/scenarios/ that exercises them (see tests/scenarios/README.md):\n  ${missing.join("\n  ")}`,
		);
	});

	test("the allow-list only shrinks: no entry is covered or stale", () => {
		const requiredSet = new Set(required);
		const stale = allowList.filter(
			(e) => covered.has(e) || !requiredSet.has(e),
		);
		assert.deepStrictEqual(
			stale,
			[],
			`Remove these entries from tests/scenarios/coverage-allowlist/<command>.json (a scenario covers them now, or the command/flag no longer exists):\n  ${stale.join("\n  ")}`,
		);
	});

	test("the allow-list gains no entries relative to the base branch", (t) => {
		const base = baseAllowList();
		if (base === undefined) {
			t.skip("base branch allow-list not available");
			return;
		}
		const baseSet = new Set(base);
		const added = allowList.filter((e) => !baseSet.has(e));
		assert.deepStrictEqual(
			added,
			[],
			`These entries are new in tests/scenarios/coverage-allowlist/<command>.json. Cover the command/flag with a scenario instead of allow-listing it:\n  ${added.join("\n  ")}`,
		);
	});

	test("a base with no allow-list counts as an empty one", () => {
		const git = (args: string[]) => {
			if (args[0] === "rev-parse") return "abc\n";
			throw new Error("not found");
		};
		assert.deepStrictEqual(resolveBaseAllowList(git, "main"), []);
		const noRef = () => {
			throw new Error("no ref");
		};
		assert.strictEqual(resolveBaseAllowList(noRef, "main"), undefined);
	});

	test("each allow-list file is sorted, has no duplicates and holds only its command", () => {
		for (const [name, entries] of allowListFiles) {
			assert.ok(
				entries.length > 0,
				`${ALLOWLIST_REL}/${name} is empty; delete it`,
			);
			assert.deepStrictEqual(
				entries,
				[...new Set(entries)].sort(),
				`${ALLOWLIST_REL}/${name} must be sorted and free of duplicates`,
			);
			const misplaced = entries.filter((e) => groupOf(e) !== name);
			assert.deepStrictEqual(
				misplaced,
				[],
				`These entries belong in another file of ${ALLOWLIST_REL}/ (one file per command, named <verb>-<resource>.json):\n  ${misplaced.join("\n  ")}`,
			);
		}
	});
});
