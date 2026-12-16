/**
 * Regression guard: `.gitignore` pattern parity for the ignore module.
 *
 * Background
 * ----------
 * `src/utils/shared/ignore.ts` is the single place that decides which files `deploy` and
 * `watch` skip. It is the project's interpretation of `.gitignore` semantics.
 * This suite pins that interpretation against the canonical gitignore rules so
 * that any reimplementation of the matcher (for example, replacing the
 * `ignore` npm package with a hand-rolled `node:path#matchesGlob` matcher) is
 * forced to preserve the observable contract — or to surface, explicitly and
 * for review, exactly where it diverges.
 *
 * The expected values below were derived from the canonical gitignore
 * reference semantics (as implemented by the `ignore` package) and are encoded
 * here as a fixed, self-contained table. The suite has NO runtime dependency
 * on the `ignore` package, so it keeps working even after that dependency is
 * removed.
 *
 * Two layers are guarded:
 *   1. The raw matcher — `loadIgnoreRules(dir).ignores(relPath)` — across a
 *      broad battery of gitignore constructs (anchoring, directory-only
 *      patterns, globs, globstar, character classes, `?`, negation, comments).
 *   2. The functional contract — `isIgnored(ig, absPath, baseDir)` — for the
 *      file-level outcomes that `deploy`/`watch` actually rely on.
 *
 * Notes on directory-only patterns
 * ---------------------------------
 * A trailing-slash pattern such as `build/` matches a *directory* named
 * `build`. The string matcher cannot know whether the bare path `"build"`
 * refers to a file or a directory, so — like the `ignore` package — it treats
 * a path WITHOUT a trailing slash as a file and does NOT match it against a
 * directory-only pattern. `"build/"` (with the trailing slash) and anything
 * beneath it (`"build/o.js"`) DO match. This is the most subtle area of
 * gitignore parity and is covered explicitly below.
 */

import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	isIgnored,
	loadDeployAlwaysRules,
	loadIgnoreRules,
	matchesGlob,
	parsePattern,
	prepareLiteralMatch,
} from "../../src/utils/shared/ignore.ts";

/**
 * A single parity case: a `.c8ignore` rule set plus the expected
 * `ignores()` verdict for a list of relative paths.
 */
interface MatcherCase {
	readonly name: string;
	readonly patterns: readonly string[];
	readonly expect: ReadonlyArray<readonly [path: string, ignored: boolean]>;
}

/**
 * Canonical gitignore expectations. Each tuple is `[relativePath, ignored]`.
 * These values are the reference gitignore semantics and must hold for any
 * matcher implementation that claims `.gitignore` parity.
 */
const MATCHER_CASES: readonly MatcherCase[] = [
	{
		name: "built-in defaults (no .c8ignore file content)",
		patterns: [],
		expect: [
			["node_modules/x", true],
			["target/y", true],
			[".git/HEAD", true],
			["src/a.bpmn", false],
			["a.bpmn", false],
			// Bare directory name without trailing slash is treated as a file.
			["node_modules", false],
			["node_modules/", true],
		],
	},
	{
		name: "directory-only pattern (build/)",
		patterns: ["build/"],
		expect: [
			["build", false],
			["build/", true],
			["build/o.js", true],
			["nested/build", false],
			["nested/build/", true],
			["nested/build/o.js", true],
			// A *file* named build.txt is unrelated to the directory pattern.
			["build.txt", false],
		],
	},
	{
		name: "anchored directory-only pattern (/dist/)",
		patterns: ["/dist/"],
		expect: [
			["dist", false],
			["dist/", true],
			["dist/o.js", true],
			// Anchored: only matches at the root, not in a nested directory.
			["nested/dist", false],
			["nested/dist/", false],
		],
	},
	{
		name: "embedded-slash pattern is anchored (src/build)",
		patterns: ["src/build"],
		expect: [
			["src/build", true],
			["src/build/", true],
			["src/build/o.js", true],
			["nested/src/build", false],
			["x/src/build/o.js", false],
		],
	},
	{
		name: "extension glob (*.log)",
		patterns: ["*.log"],
		expect: [
			["a.log", true],
			["sub/b.log", true],
			["sub/deep/c.log", true],
			["a.txt", false],
		],
	},
	{
		name: "leading globstar (**/temp-*.bpmn)",
		patterns: ["**/temp-*.bpmn"],
		expect: [
			// Leading **/ also matches at zero depth.
			["temp-x.bpmn", true],
			["sub/temp-y.bpmn", true],
			["main.bpmn", false],
		],
	},
	{
		name: "negation re-includes a specific file",
		patterns: ["*.draft.bpmn", "!important.draft.bpmn"],
		expect: [
			["a.draft.bpmn", true],
			["important.draft.bpmn", false],
			["sub/important.draft.bpmn", false],
			["sub/x.draft.bpmn", true],
		],
	},
	{
		name: "negation cannot re-include inside an ignored directory",
		patterns: ["logs/", "!logs/keep.txt"],
		expect: [
			["logs", false],
			["logs/", true],
			["logs/a.txt", true],
			// gitignore rule: a file cannot be re-included if its parent
			// directory is excluded — the negation has no effect here.
			["logs/keep.txt", true],
		],
	},
	{
		name: "negation re-includes a directory excluded by wildcard",
		patterns: ["*/", "!keep/"],
		expect: [
			["keep/", false],
			["keep/kept.bpmn", false],
			["other/", true],
			["other/other.bpmn", true],
		],
	},
	{
		name: "negation re-includes an explicitly excluded directory",
		patterns: ["keep/", "!keep/"],
		expect: [
			["keep/", false],
			["keep/kept.bpmn", false],
			["other/other.bpmn", false],
		],
	},
	{
		name: "directory negation preserves independently excluded files",
		patterns: ["keep/", "*.bpmn", "!keep/"],
		expect: [
			["keep/", false],
			["keep/private.bpmn", true],
			["keep/readme.txt", false],
		],
	},
	{
		name: "directory negation preserves excluded child directories",
		patterns: ["keep/", "keep/private/", "!keep/"],
		expect: [
			["keep/", false],
			["keep/private/", true],
			["keep/private/secret.bpmn", true],
			["keep/public/", false],
		],
	},
	{
		name: "directory-only globstar (keep/**/) matches subfolders, not keep/ itself",
		patterns: ["keep/**/"],
		expect: [
			["a.bpmn", false],
			["keep/", false],
			["keep/kept.bpmn", false],
			["keep/sub/", true],
			["keep/sub/s.bpmn", true],
			["keep/sub/deep/", true],
			["keep/sub/deep/d.bpmn", true],
			["other/other.bpmn", false],
		],
	},
	{
		name: "directory-only globstar negation cannot re-open an excluded folder",
		patterns: ["keep/", "!keep/**/"],
		expect: [
			["a.bpmn", false],
			["keep/", true],
			["keep/kept.bpmn", true],
			["keep/sub/", true],
			["keep/sub/s.bpmn", true],
			["other/other.bpmn", false],
		],
	},
	{
		name: "directory-only globstar negation after wildcard exclusion",
		patterns: ["*/", "!keep/**/"],
		expect: [
			["a.bpmn", false],
			["keep/", true],
			["keep/kept.bpmn", true],
			["keep/sub/s.bpmn", true],
			["other/other.bpmn", true],
		],
	},
	{
		name: "recursive directory negation re-includes matching files at any depth",
		patterns: ["*.bpmn", "!keep/**"],
		expect: [
			["keep/", false],
			["keep/public/a.bpmn", false],
			["other/a.bpmn", true],
		],
	},
	{
		name: "recursive exclusion keeps matching descendants when a directory is negated",
		patterns: ["foo/**", "!foo/bar/"],
		expect: [
			["foo/", false],
			["foo/bar/", false],
			["foo/bar/a.bpmn", true],
			["foo/bar/nested/a.bpmn", true],
			["foo/baz/a.bpmn", true],
		],
	},
	{
		name: "later parent negation consistently re-includes child directories",
		patterns: ["parent/", "parent/child/", "!parent/child/", "!parent/"],
		expect: [
			["parent/", false],
			["parent/child/", false],
			["parent/child/file.bpmn", false],
		],
	},
	{
		name: "negation re-includes a directory matched by a child wildcard",
		patterns: ["logs/*", "!logs/keep/"],
		expect: [
			["logs/", false],
			["logs/keep/", false],
			["logs/keep/k.bpmn", false],
			["logs/other/other.bpmn", true],
		],
	},
	{
		name: "single-level wildcard directory (foo/*)",
		patterns: ["foo/*"],
		expect: [
			["foo/a", true],
			["foo/a/b", true],
			["foo", false],
			["foo/", false],
		],
	},
	{
		name: "globstar directory (foo/**)",
		patterns: ["foo/**"],
		expect: [
			["foo/a", true],
			["foo/a/b", true],
			["foo", false],
			["foo/", false],
		],
	},
	{
		name: "middle globstar (a/**/b)",
		patterns: ["a/**/b"],
		expect: [
			["a/b", true],
			["a/x/b", true],
			["a/x/y/b", true],
			// Once a/.../b matches, everything beneath it is ignored too.
			["a/b/c", true],
		],
	},
	{
		name: "single-character wildcard (?oo.bpmn)",
		patterns: ["?oo.bpmn"],
		expect: [
			["foo.bpmn", true],
			// ? matches exactly one character.
			["fooo.bpmn", false],
			["sub/foo.bpmn", true],
		],
	},
	{
		name: "character class ([abc].bpmn)",
		patterns: ["[abc].bpmn"],
		expect: [
			["a.bpmn", true],
			["d.bpmn", false],
			["sub/b.bpmn", true],
		],
	},
	{
		name: "comments and blank lines are ignored",
		patterns: ["#comment", "  ", "real.bpmn"],
		expect: [
			["real.bpmn", true],
			// The "#comment" line is a comment, not a pattern.
			["comment", false],
		],
	},
	{
		name: "non-directory pattern matches files and directories (foo)",
		patterns: ["foo", "!foo/bar"],
		expect: [
			["foo", true],
			["foo/", true],
			// Parent excluded → negation of a child has no effect.
			["foo/bar", true],
			["foo/baz", true],
		],
	},
	{
		name: "bare name matches at any depth, as file or directory (build)",
		patterns: ["build"],
		expect: [
			["build", true],
			["build/", true],
			["build/x", true],
			["x/build", true],
			["x/build/y", true],
			["build.txt", false],
		],
	},
	{
		name: "root-anchored glob (/*.bpmn)",
		patterns: ["/*.bpmn"],
		expect: [
			["a.bpmn", true],
			["sub/b.bpmn", false],
		],
	},
	{
		name: "non-anchored directory-only pattern matches at any depth (sub/)",
		patterns: ["sub/"],
		expect: [
			["sub", false],
			["sub/", true],
			["sub/a", true],
			["x/sub", false],
			["x/sub/", true],
			["x/sub/a", true],
		],
	},
	// Wildcards match dot-prefixed names, as in gitignore.
	{
		name: "directory-only globstar (keep/**/) matches dot-prefixed subfolders",
		patterns: ["keep/**/"],
		expect: [
			["a.bpmn", false],
			["keep/kept.bpmn", false],
			["keep/.archive/", true],
			["keep/.archive/old.bpmn", true],
			["keep/sub/s.bpmn", true],
			[".dot/dt.bpmn", false],
		],
	},
	{
		name: "globstar directory (keep/**) matches dot-prefixed entries",
		patterns: ["keep/**"],
		expect: [
			["a.bpmn", false],
			["keep/kept.bpmn", true],
			["keep/.archive/", true],
			["keep/.archive/old.bpmn", true],
			["keep/.hidden.bpmn", true],
			[".dot/dt.bpmn", false],
		],
	},
	{
		name: "wildcard directory (*/) matches dot-prefixed folders",
		patterns: ["*/", "!keep/**/"],
		expect: [
			["a.bpmn", false],
			[".dot/", true],
			[".dot/dt.bpmn", true],
			["keep/kept.bpmn", true],
			["keep/.archive/old.bpmn", true],
		],
	},
	{
		name: "wildcards match dot-prefixed names (*.log, ?git, **/x)",
		patterns: ["*.log", "**/cache/", "?env"],
		expect: [
			[".log", true],
			["a/.x.log", true],
			[".hidden/cache/a", true],
			[".env", true],
			["xenv", true],
			["a.bpmn", false],
		],
	},
	{
		name: "? keeps its character count on dot-prefixed names",
		patterns: ["*???/", "??x"],
		expect: [
			[".a/", false],
			[".a/f.bpmn", false],
			[".ab/", true],
			[".ab/f.bpmn", true],
			[".x", false],
			[".ax", true],
			["abx", true],
		],
	},
	{
		name: "bracket classes match a leading dot ([.]archive/, [!.]*/)",
		patterns: ["[.]archive/", "[!.]*/"],
		expect: [
			[".archive/", true],
			[".archive/old.bpmn", true],
			["xarchive/a.bpmn", true],
			[".other/", false],
			[".other/o.bpmn", false],
			["sub/s.bpmn", true],
		],
	},
	{
		name: "class with a literal hyphen keeps its members ([.-]archive/)",
		patterns: ["[.-]archive/"],
		expect: [
			[".archive/a.bpmn", true],
			["-archive/a.bpmn", true],
			["xarchive/a.bpmn", false],
		],
	},
	{
		name: "negated class with a hyphen ([!.-]archive/)",
		patterns: ["[!.-]archive/"],
		expect: [
			[".archive/a.bpmn", false],
			["-archive/a.bpmn", false],
			["xarchive/a.bpmn", true],
		],
	},
	{
		name: "negated class ending in a range to - ([!.+--]eep/)",
		patterns: ["[!.+--]eep/"],
		expect: [
			["keep/a.bpmn", true],
			[".eep/a.bpmn", false],
			["-eep/a.bpmn", false],
			[",eep/a.bpmn", false],
		],
	},
	{
		name: "negated class with a POSIX class then -- ([!.[:digit:]--]eep/)",
		patterns: ["[!.[:digit:]--]eep/"],
		expect: [
			["keep/a.bpmn", true],
			[".eep/a.bpmn", false],
			["1eep/a.bpmn", false],
			["-eep/a.bpmn", false],
		],
	},
	{
		name: "negated class with a range then a literal - ([!a-c-]eep/)",
		patterns: ["[!a-c-]eep/"],
		expect: [
			["keep/a.bpmn", true],
			["beep/a.bpmn", false],
			["-eep/a.bpmn", false],
		],
	},
	{
		name: "negated class with a leading - ([!-.]eep/)",
		patterns: ["[!-.]eep/"],
		expect: [
			["keep/a.bpmn", true],
			[".eep/a.bpmn", false],
			["-eep/a.bpmn", false],
		],
	},
	{
		name: "negated class with a leading - ([!-.]*/)",
		patterns: ["[!-.]*/"],
		expect: [
			["a.bpmn", false],
			["keep/kept.bpmn", true],
			["keep/.archive/old.bpmn", true],
			["keep/sub/s.bpmn", true],
			[".dot/dt.bpmn", false],
		],
	},
	{
		name: "negated class with a leading - ([^-.]eep/)",
		patterns: ["[^-.]eep/"],
		expect: [
			["keep/a.bpmn", true],
			[".eep/a.bpmn", false],
			["-eep/a.bpmn", false],
		],
	},
	{
		name: "negated class with a leading - ([^-.]*/)",
		patterns: ["[^-.]*/"],
		expect: [
			["a.bpmn", false],
			["keep/kept.bpmn", true],
			["keep/.archive/old.bpmn", true],
			["keep/sub/s.bpmn", true],
			[".dot/dt.bpmn", false],
		],
	},
	{
		name: "negated class with a leading ] ([!].]eep/)",
		patterns: ["[!].]eep/"],
		expect: [
			["keep/a.bpmn", true],
			[".eep/a.bpmn", false],
			["]eep/a.bpmn", false],
		],
	},
	{
		name: "negated class with a leading ] ([!].]*/)",
		patterns: ["[!].]*/"],
		expect: [
			["a.bpmn", false],
			["keep/kept.bpmn", true],
			["keep/.archive/old.bpmn", true],
			["keep/sub/s.bpmn", true],
			[".dot/dt.bpmn", false],
		],
	},
	{
		name: "range that contains the dot ([+-0]archive/)",
		patterns: ["[+-0]archive/"],
		expect: [
			[".archive/a.bpmn", true],
			["-archive/a.bpmn", true],
			["xarchive/a.bpmn", false],
		],
	},
	{
		name: "negated range that contains the dot ([!+-0]archive/)",
		patterns: ["[!+-0]archive/"],
		expect: [
			[".archive/a.bpmn", false],
			["xarchive/a.bpmn", true],
		],
	},
	{
		name: "POSIX class next to a literal dot ([[:alpha:].]archive/)",
		patterns: ["[[:alpha:].]archive/"],
		expect: [
			["aarchive/a.bpmn", true],
			[".archive/a.bpmn", true],
			["1archive/a.bpmn", false],
		],
	},
	{
		name: "unescaped literal braces (process{draft}.bpmn)",
		patterns: ["process{draft}.bpmn"],
		expect: [
			["process{draft}.bpmn", true],
			["processdraft.bpmn", false],
		],
	},
	{
		name: "unbalanced braces stay literal (a{b.bpmn, c}.bpmn)",
		patterns: ["a{b.bpmn", "c}.bpmn"],
		expect: [
			["a{b.bpmn", true],
			["c}.bpmn", true],
			["ab.bpmn", false],
		],
	},
	{
		name: "escaped bangs stay literal across brace alternatives",
		patterns: ["res/{\\!,foo}(bar).bpmn"],
		expect: [
			["res/!(bar).bpmn", true],
			["res/foo(bar).bpmn", true],
			["res/unrelated.bpmn", false],
		],
	},
	{
		name: "dollar-prefixed brace groups stay literal",
		patterns: ["\x24{draft,final}.bpmn"],
		expect: [
			["\x24{draft,final}.bpmn", true],
			["draft.bpmn", false],
			["final.bpmn", false],
		],
	},
	{
		name: "literal marker characters do not collide with translated punctuation",
		patterns: [
			"p\\\\*.bpmn",
			"p\\{*.bpmn",
			"p\\}*.bpmn",
			"p,*.bpmn",
			"p!*.bpmn",
		],
		expect: [
			["p\\name.bpmn", true],
			["p\uE001name.bpmn", false],
			["p{name.bpmn", true],
			["p\uE002name.bpmn", false],
			["p}name.bpmn", true],
			["p\uE003name.bpmn", false],
			["p,name.bpmn", true],
			["p\uE004name.bpmn", false],
			["p!name.bpmn", true],
			["p\uE005name.bpmn", false],
		],
	},
	{
		name: "literal marker patterns stay distinct from translated punctuation",
		patterns: ["p\uE004name.bpmn"],
		expect: [
			["p\uE004name.bpmn", true],
			["p,name.bpmn", false],
			["p\uE003name.bpmn", false],
		],
	},
	{
		name: "literal punctuation markers stay outside broad Unicode ranges",
		patterns: ["[\u0080-\uFFFF]*.bpmn"],
		expect: [
			[",a.bpmn", false],
			["!a.bpmn", false],
			["{a.bpmn", false],
			["\uE100a.bpmn", true],
		],
	},
	{
		name: "literal punctuation markers remain in ranges that include them",
		patterns: ["[\u0001-\uFFFF]*.bpmn"],
		expect: [
			[",a.bpmn", true],
			["!a.bpmn", true],
			["{a.bpmn", true],
		],
	},
	{
		name: "literal dot marker does not match dot-prefixed names",
		patterns: [".dot.bpmn"],
		expect: [
			[".dot.bpmn", true],
			["\uE000dot.bpmn", false],
		],
	},
	{
		name: "POSIX punct class matches braces and backslash ([[:punct:]]a.bpmn)",
		patterns: ["[[:punct:]]a.bpmn"],
		expect: [
			["{a.bpmn", true],
			["}a.bpmn", true],
			["\\a.bpmn", true],
			["-a.bpmn", true],
			["ba.bpmn", false],
		],
	},
	{
		name: "negated POSIX punct class rejects braces ([![:punct:]]a.bpmn)",
		patterns: ["[![:punct:]]a.bpmn"],
		expect: [
			["{a.bpmn", false],
			["}a.bpmn", false],
			["\\a.bpmn", false],
			["ba.bpmn", true],
		],
	},
	{
		name: "remapped literals preserve POSIX control-class membership",
		patterns: ["[\\^@-\uFFFF[:cntrl:]]*.bpmn"],
		expect: [
			[",a.bpmn", false],
			["@a.bpmn", true],
		],
	},
	// Backslash escapes. Expected values checked with
	// `git check-ignore --no-index`.
	{
		name: "literal commas outside a brace group (a,b.bpmn, [,x]y)",
		patterns: ["a,b.bpmn", "[,x]y"],
		expect: [
			["a,b.bpmn", true],
			["a.bpmn", false],
			[",y", true],
			["xy", true],
			["ay", false],
		],
	},
	{
		name: "a range with a comma as an endpoint (x[,-0].bpmn, x[:,-0].bpmn)",
		patterns: ["x[,-0].bpmn", "y[:,-0].bpmn"],
		expect: [
			["x,.bpmn", true],
			["x-.bpmn", true],
			["x..bpmn", true],
			["x0.bpmn", true],
			["xa.bpmn", false],
			["y-.bpmn", true],
			["y:.bpmn", true],
			["ya.bpmn", false],
		],
	},
	{
		name: "a range ending in a comma (x[+-,].bpmn)",
		patterns: ["x[+-,].bpmn"],
		expect: [
			["x+.bpmn", true],
			["x,.bpmn", true],
			["x-.bpmn", false],
		],
	},
	{
		name: "an inverted range matches its start only (x[b-:].bpmn)",
		patterns: ["x[b-:].bpmn", "y[!b-:].bpmn"],
		expect: [
			["xb.bpmn", true],
			["x:.bpmn", false],
			["xc.bpmn", false],
			["yb.bpmn", false],
			["yc.bpmn", true],
			["y:.bpmn", true],
		],
	},
	{
		name: "a leading - as a range start (x[--0].bpmn)",
		patterns: ["x[--0].bpmn"],
		expect: [
			["x..bpmn", true],
			["x-.bpmn", true],
			["x0.bpmn", true],
			["xa.bpmn", false],
		],
	},
	{
		name: "a leading - as a range start in a negated class (x[!--0].bpmn)",
		patterns: ["x[!--0].bpmn"],
		expect: [
			["x..bpmn", false],
			["x-.bpmn", false],
			["xa.bpmn", true],
		],
	},
	{
		name: "escaped [ before a colon is not a POSIX class ([\\[:digit:]].bpmn)",
		patterns: ["[\\[:digit:]].bpmn"],
		expect: [
			["1.bpmn", false],
			["d].bpmn", true],
			["[].bpmn", true],
			[":].bpmn", true],
		],
	},
	{
		name: "a range ending in [ before a colon ([Z-\\[:]x.bpmn)",
		patterns: ["[Z-\\[:]x.bpmn"],
		expect: [
			["Zx.bpmn", true],
			["[x.bpmn", true],
			[":x.bpmn", true],
			["ax.bpmn", false],
		],
	},
	{
		name: "a range ends in [ even before a POSIX class name ([a-[:digit:]].bpmn)",
		patterns: ["[a-[:digit:]].bpmn"],
		expect: [
			["a.bpmn", false],
			["1.bpmn", false],
			["a].bpmn", true],
			["g].bpmn", true],
			["b].bpmn", false],
		],
	},
	{
		name: "a range ends in [ in a negated class ([!A-[:digit:]].bpmn)",
		patterns: ["[!A-[:digit:]].bpmn"],
		expect: [
			["1.bpmn", false],
			["Z.bpmn", false],
			["1].bpmn", true],
			["a].bpmn", true],
			["Z].bpmn", false],
			["d].bpmn", false],
		],
	},
	{
		name: "an escaped range start before [:name: ([\\A-[:digit:]].bpmn)",
		patterns: ["[\\A-[:digit:]].bpmn"],
		expect: [
			["Z.bpmn", false],
			["Z].bpmn", true],
			["1].bpmn", false],
		],
	},
	{
		name: "a - after a range is literal before a POSIX class ([a-c-[:digit:]].bpmn)",
		patterns: ["[a-c-[:digit:]].bpmn"],
		expect: [
			["b.bpmn", true],
			["1.bpmn", true],
			["-.bpmn", true],
			["b].bpmn", false],
		],
	},
	{
		name: "escaped - in a negated class ([!.\\-]*/)",
		patterns: ["[!.\\-]*/"],
		expect: [
			["a.bpmn", false],
			["keep/k.bpmn", true],
			["-y/dy.bpmn", false],
			[".dot/dt.bpmn", false],
		],
	},
	{
		name: "escaped leading - in a negated class ([!\\-.]*/)",
		patterns: ["[!\\-.]*/"],
		expect: [
			["keep/k.bpmn", true],
			["-y/dy.bpmn", false],
			[".dot/dt.bpmn", false],
		],
	},
	{
		name: "escaped - in a class ([\\-.]*/)",
		patterns: ["[\\-.]*/"],
		expect: [
			["keep/k.bpmn", false],
			["-y/dy.bpmn", true],
			[".dot/dt.bpmn", true],
		],
	},
	{
		name: "escaped ] in a class ([\\]x]y)",
		patterns: ["[\\]x]y"],
		expect: [
			["]y", true],
			["xy", true],
			["ay", false],
		],
	},
	{
		name: "escaped * (\\*.bpmn)",
		patterns: ["\\*.bpmn"],
		expect: [
			["a.bpmn", false],
			["*.bpmn", true],
			["sub/*.bpmn", true],
		],
	},
	{
		name: "escaped ? (a\\?)",
		patterns: ["a\\?"],
		expect: [
			["a?", true],
			["ab", false],
		],
	},
	{
		name: "escaped [ and ] (\\[x\\])",
		patterns: ["\\[x\\]"],
		expect: [
			["[x]", true],
			["x", false],
		],
	},
	{
		name: "escaped leading # and ! (\\#a, \\!b)",
		patterns: ["\\#a", "\\!b"],
		expect: [
			["#a", true],
			["!b", true],
			["a", false],
			["b", false],
		],
	},
	{
		name: "escaped trailing space (a\\ )",
		patterns: ["a\\ "],
		expect: [
			["a ", true],
			["a", false],
		],
	},
	{
		name: "escaped literal backslash (\\\\*.bpmn)",
		patterns: ["\\\\*.bpmn"],
		expect: [
			["\\a.bpmn", true],
			["a.bpmn", false],
			["sub/a.bpmn", false],
		],
	},
	{
		name: "escaped braces stay literal (\\{a,b\\}.bpmn)",
		patterns: ["\\{a,b\\}.bpmn"],
		expect: [
			["{a,b}.bpmn", true],
			["a.bpmn", false],
			["b.bpmn", false],
		],
	},
	{
		name: "escaped ! as a range start ([\\!-a].bpmn)",
		patterns: ["[\\!-a].bpmn"],
		expect: [
			["a.bpmn", true],
			["!.bpmn", true],
			// Not a letter: matching is case-insensitive on macOS and Windows.
			["~.bpmn", false],
		],
	},
	{
		name: "escaped ^ as a range start ([\\^-a].bpmn)",
		patterns: ["[\\^-a].bpmn"],
		expect: [
			["a.bpmn", true],
			["_.bpmn", true],
			["z.bpmn", false],
		],
	},
	{
		name: "class of only escaped ! and ^ ([\\!^].bpmn, [\\^!].bpmn)",
		patterns: ["[\\!^]x.bpmn", "[\\^!]y.bpmn"],
		expect: [
			["!x.bpmn", true],
			["^x.bpmn", true],
			["ax.bpmn", false],
			["!y.bpmn", true],
			["^y.bpmn", true],
			["ay.bpmn", false],
		],
	},
	{
		name: "class of only ! and ^ plus a hyphen ([\\!^-]z.bpmn)",
		patterns: ["[\\!^-]z.bpmn"],
		expect: [
			["!z.bpmn", true],
			["-z.bpmn", true],
			["az.bpmn", false],
		],
	},
	{
		name: "escaped ] as a range end ([A-\\]].bpmn)",
		patterns: ["[A-\\]].bpmn"],
		expect: [
			["A.bpmn", true],
			["].bpmn", true],
			["\\.bpmn", true],
			// Not a letter: matching is case-insensitive on macOS and Windows.
			["^.bpmn", false],
		],
	},
	{
		name: "literal dot patterns still require the dot (.*/)",
		patterns: [".*/"],
		expect: [
			[".dot/dt.bpmn", true],
			["keep/.archive/old.bpmn", true],
			["keep/sub/s.bpmn", false],
		],
	},
];

describe(".c8ignore — .gitignore matcher parity (regression guard)", () => {
	let workDir: string;

	beforeEach(() => {
		workDir = mkdtempSync(join(tmpdir(), "c8ignore-parity-"));
	});

	afterEach(() => {
		rmSync(workDir, { recursive: true, force: true });
	});

	for (const { name, patterns, expect } of MATCHER_CASES) {
		test(name, () => {
			writeFileSync(
				join(workDir, ".c8ignore"),
				patterns.length > 0 ? `${patterns.join("\n")}\n` : "",
			);
			const ig = loadIgnoreRules(workDir);
			for (const [relPath, ignored] of expect) {
				assert.strictEqual(
					ig.ignores(relPath),
					ignored,
					`patterns ${JSON.stringify(patterns)} → ignores(${JSON.stringify(relPath)}) ` +
						`expected ${ignored} but got ${ig.ignores(relPath)}`,
				);
			}
		});
	}

	test("remapping preserves positive and negated POSIX class membership", () => {
		const blockedCandidates = Array.from(
			{ length: 0xf8ff - 0xe100 + 1 },
			(_, index) => String.fromCodePoint(0xe100 + index),
		).join("");
		const path = `,${blockedCandidates}`;

		for (const pattern of ["[[:cntrl:]]*", "[![:cntrl:]]*"]) {
			const parsed = parsePattern(pattern);
			assert.ok(parsed);
			const expected = parsed.globs.some((glob) => matchesGlob(path, glob));
			const remapped = prepareLiteralMatch(path, parsed.globs);
			assert.equal(
				remapped.globs.some((glob) => matchesGlob(remapped.path, glob)),
				expected,
				`remapping changed membership for ${pattern}`,
			);
		}
	});
});

describe(".c8ignore — isIgnored() functional contract for deploy/watch", () => {
	let baseDir: string;

	beforeEach(() => {
		baseDir = mkdtempSync(join(tmpdir(), "c8ignore-iso-"));
		writeFileSync(
			join(baseDir, ".c8ignore"),
			`${["build/", "logs/", "*.log", "!logs/keep.txt"].join("\n")}\n`,
		);
		mkdirSync(join(baseDir, "build"));
		mkdirSync(join(baseDir, "logs"));
		mkdirSync(join(baseDir, "src"));
		mkdirSync(join(baseDir, "node_modules"));
	});

	afterEach(() => {
		rmSync(baseDir, { recursive: true, force: true });
	});

	/**
	 * Files inside ignored directories, files matched by a glob, and files
	 * that escaped negation are the outcomes `deploy`/`watch` depend on.
	 * These must remain stable across any matcher reimplementation.
	 */
	const fileExpectations: ReadonlyArray<
		readonly [label: string, segments: readonly string[], ignored: boolean]
	> = [
		["file inside build/ is ignored", ["build", "o.js"], true],
		["file inside logs/ is ignored", ["logs", "a.txt"], true],
		["negation blocked by ignored parent dir", ["logs", "keep.txt"], true],
		["glob-matched file is ignored", ["a.log"], true],
		["file inside node_modules/ is ignored", ["node_modules", "x.bpmn"], true],
		["normal source file is not ignored", ["src", "a.bpmn"], false],
	];

	for (const [label, segments, ignored] of fileExpectations) {
		test(label, () => {
			const ig = loadIgnoreRules(baseDir);
			const abs = join(baseDir, ...segments);
			assert.strictEqual(isIgnored(ig, abs, baseDir), ignored);
		});
	}

	test("re-included directory entries stay traversable through absolute paths", () => {
		writeFileSync(join(baseDir, ".c8ignore"), "logs/*\n!logs/keep/\n");
		const keepDir = join(baseDir, "logs", "keep");
		mkdirSync(keepDir, { recursive: true });
		writeFileSync(join(keepDir, "kept.bpmn"), "");

		const ig = loadIgnoreRules(baseDir);
		assert.strictEqual(isIgnored(ig, `${keepDir}/`, baseDir), false);
		assert.strictEqual(
			isIgnored(ig, join(keepDir, "kept.bpmn"), baseDir),
			false,
		);
	});

	test("paths outside the base directory are never ignored", () => {
		const ig = loadIgnoreRules(baseDir);
		assert.strictEqual(
			isIgnored(ig, join(baseDir, "..", "a.log"), baseDir),
			false,
		);
		assert.strictEqual(
			isIgnored(ig, "/some/other/root/build/o.js", baseDir),
			false,
		);
	});

	test("the base directory itself is never ignored", () => {
		const ig = loadIgnoreRules(baseDir);
		assert.strictEqual(isIgnored(ig, baseDir, baseDir), false);
	});
});

describe(".c8ignore — deploy-always rules keep escaped trailing spaces", () => {
	test("!a\\  re-includes the file `a `", () => {
		const dir = mkdtempSync(join(tmpdir(), "c8ignore-always-"));
		try {
			writeFileSync(join(dir, ".c8ignore"), "*\n!a\\ \n");
			const rules = loadDeployAlwaysRules(dir);
			assert.ok(rules, "expected deploy-always rules");
			assert.strictEqual(rules.ignores("a "), true);
			assert.strictEqual(rules.ignores("a"), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
