/**
 * npm records hosted git plugin sources as `github:o/repo`; reloading one
 * with `load plugin --from <url>` must still match its store manifest entry.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { normalizePluginSourceSpec } from "../../src/utils/index.ts";

describe("normalizePluginSourceSpec", () => {
	for (const url of [
		"https://github.com/o/repo",
		"https://github.com/o/repo/",
		"https://github.com/o/repo.git",
		"git+https://github.com/o/repo.git",
		"git+ssh://git@github.com/o/repo.git",
		"git://github.com/o/repo.git",
		"git@github.com:o/repo.git",
		"github:o/repo",
	]) {
		test(`${url} matches npm's github:o/repo`, () => {
			assert.strictEqual(
				normalizePluginSourceSpec(url),
				normalizePluginSourceSpec("github:o/repo"),
			);
		});
	}

	test("keeps the ref", () => {
		assert.strictEqual(
			normalizePluginSourceSpec("git+https://github.com/o/repo.git#v1"),
			"github:o/repo#v1",
		);
		assert.notStrictEqual(
			normalizePluginSourceSpec("https://github.com/o/repo#v1"),
			normalizePluginSourceSpec("github:o/repo#v2"),
		);
	});

	test("maps gitlab and bitbucket", () => {
		assert.strictEqual(
			normalizePluginSourceSpec("https://gitlab.com/o/repo.git"),
			"gitlab:o/repo",
		);
		assert.strictEqual(
			normalizePluginSourceSpec("https://bitbucket.org/o/repo"),
			"bitbucket:o/repo",
		);
	});

	test("keeps nested GitLab namespaces in every form", () => {
		for (const spec of [
			"https://gitlab.com/team/sub/plugin.git",
			"git+ssh://git@gitlab.com/team/sub/plugin.git",
			"git@gitlab.com:team/sub/plugin.git",
			"gitlab:team/sub/plugin",
		]) {
			assert.strictEqual(
				normalizePluginSourceSpec(spec),
				"gitlab:team/sub/plugin",
				spec,
			);
		}
	});

	test("does not map nested paths on single-owner hosts", () => {
		assert.strictEqual(
			normalizePluginSourceSpec("https://github.com/o/repo/tree"),
			"https://github.com/o/repo/tree",
		);
		assert.strictEqual(
			normalizePluginSourceSpec("github:o/x/repo"),
			"github:o/x/repo",
		);
	});

	test("does not merge different repos or other hosts", () => {
		assert.notStrictEqual(
			normalizePluginSourceSpec("https://github.com/o/a"),
			normalizePluginSourceSpec("github:o/b"),
		);
		assert.strictEqual(
			normalizePluginSourceSpec("git+https://example.com/o/repo.git"),
			"https://example.com/o/repo.git",
		);
	});

	test("keeps artifact URLs with queries or GitLab routes distinct", () => {
		const a =
			"https://gitlab.com/g/r/-/jobs/artifacts/main/raw/plugin.tgz?job=plugin-a";
		const b =
			"https://gitlab.com/g/r/-/jobs/artifacts/main/raw/plugin.tgz?job=plugin-b";
		assert.strictEqual(normalizePluginSourceSpec(a), a);
		assert.notStrictEqual(
			normalizePluginSourceSpec(a),
			normalizePluginSourceSpec(b),
		);
		assert.strictEqual(
			normalizePluginSourceSpec("https://github.com/o/repo?x=1"),
			"https://github.com/o/repo?x=1",
		);
		const route = "https://gitlab.com/g/r/-/archive/main/r-main.tgz";
		assert.strictEqual(normalizePluginSourceSpec(route), route);
	});

	test("keeps /a and /a/ distinct for plain HTTP URLs", () => {
		assert.notStrictEqual(
			normalizePluginSourceSpec("https://plugins.example.com/a"),
			normalizePluginSourceSpec("https://plugins.example.com/a/"),
		);
		assert.strictEqual(
			normalizePluginSourceSpec("https://plugins.example.com/a/"),
			"https://plugins.example.com/a/",
		);
	});

	test("does not treat Object.prototype names as hosted git hosts", () => {
		for (const host of ["constructor", "toString", "__proto__"]) {
			assert.notStrictEqual(
				normalizePluginSourceSpec(`http://${host}/a/b`),
				normalizePluginSourceSpec(`http://${host}/a/b/`),
			);
			assert.strictEqual(
				normalizePluginSourceSpec(`${host}.x:a/b`),
				`${host}.x:a/b`,
			);
		}
	});

	test("keeps a double-slash root distinct from a single root", () => {
		assert.notStrictEqual(
			normalizePluginSourceSpec("https://h.example.com/"),
			normalizePluginSourceSpec("https://h.example.com//"),
		);
	});

	test("ends the authority at a backslash so the path keeps its case", () => {
		assert.notStrictEqual(
			normalizePluginSourceSpec("https://plugins.example.com\\A/plugin.tgz"),
			normalizePluginSourceSpec("https://plugins.example.com\\a/plugin.tgz"),
		);
	});

	test("normalizes only the scheme and host case", () => {
		assert.strictEqual(
			normalizePluginSourceSpec("HTTPS://Plugins.Example.com/a"),
			"https://plugins.example.com/a",
		);
		assert.strictEqual(
			normalizePluginSourceSpec("https://plugins.example.com/"),
			normalizePluginSourceSpec("https://plugins.example.com"),
		);
		assert.strictEqual(
			normalizePluginSourceSpec("http://plugins.example.com/#v1"),
			"http://plugins.example.com#v1",
		);
		assert.notStrictEqual(
			normalizePluginSourceSpec("https://plugins.example.com//"),
			normalizePluginSourceSpec("https://plugins.example.com"),
		);
		assert.strictEqual(
			normalizePluginSourceSpec("https://plugins.example.com/A/x.tgz"),
			"https://plugins.example.com/A/x.tgz",
		);
	});

	test("gives distinct GitLab archive URLs distinct keys", () => {
		const a = "https://gitlab.com/g/r/-/archive/main/r-main.tgz";
		const b = "https://gitlab.com/g/r/-/archive/v2/r-v2.tgz";
		assert.notStrictEqual(
			normalizePluginSourceSpec(a),
			normalizePluginSourceSpec(b),
		);
	});

	test("keeps a query string verbatim, even ?/ or a bare ?", () => {
		for (const q of ["?/", "?", "?job=build"]) {
			const url = `https://gitlab.com/g/r${q}`;
			assert.notStrictEqual(
				normalizePluginSourceSpec(url),
				normalizePluginSourceSpec("https://gitlab.com/g/r"),
			);
			assert.strictEqual(normalizePluginSourceSpec(url), url);
		}
	});
});
