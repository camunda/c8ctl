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

	test("does not merge different repos or other hosts", () => {
		assert.notStrictEqual(
			normalizePluginSourceSpec("https://github.com/o/a"),
			normalizePluginSourceSpec("github:o/b"),
		);
		assert.strictEqual(
			normalizePluginSourceSpec("git+https://example.com/o/repo.git/"),
			"https://example.com/o/repo.git",
		);
	});
});
