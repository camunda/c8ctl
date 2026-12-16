#!/usr/bin/env node
// Publishes the package for semantic-release, through @semantic-release/exec.
//
//   node scripts/release/npm-publish.mjs publish <version> [channel]
//   node scripts/release/npm-publish.mjs add-channel <version> [channel]
//
// It replaces @semantic-release/npm, which installs its own copy of npm whose
// bundled tar, glob, minimatch and undici carry advisories that no npm release
// fixes yet (https://github.com/npm/cli/issues/10404). This script publishes with
// the npm that comes with the runner's Node instead, which authenticates with
// npm trusted publishing (GitHub OIDC) on its own. See RELEASE.md.
//
// `npm version` (the prepare step, in .releaserc.json) has already written the
// release version into package.json. The channel is semantic-release's
// `nextRelease.channel`: "alpha" on main, empty on the release branch, which
// publishes under the `latest` dist-tag.
//
// stdout carries only the release info JSON that @semantic-release/exec reads;
// npm's own output goes to stderr.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// The first npm with trusted publishing (OIDC) in `npm publish`.
export const MIN_NPM = "11.5.1";

export function distTag(channel) {
	return channel ? channel : "latest";
}

export function atLeast(version, minimum) {
	const parse = (v) => v.split("-")[0].split(".").map(Number);
	const [a, b] = [parse(version), parse(minimum)];
	for (let i = 0; i < 3; i++) {
		if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	}
	return true;
}

export function releaseInfo(name, version, channel) {
	const tag = distTag(channel);
	return {
		name: `npm package (@${tag} dist-tag)`,
		url: `https://www.npmjs.com/package/${name}/v/${version}`,
		channel: channel || undefined,
	};
}

function fail(message) {
	process.stderr.write(`npm-publish: ${message}\n`);
	process.exit(1);
}

function npm(args) {
	const result = spawnSync("npm", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
	});
	if (result.error) fail(`could not run npm: ${result.error.message}`);
	return result;
}

function main([command, version, channel = ""]) {
	if (command === "add-channel") {
		// semantic-release adds a channel only when a version released on one
		// branch becomes reachable from a branch of another channel. With alpha
		// prereleases on main and stable releases on release, it never does: a
		// promotion publishes a new stable version. Fail loudly rather than skip,
		// so a future branch setup that needs it is noticed.
		fail(
			`semantic-release asked to add ${version} to the "${distTag(channel)}" dist-tag. ` +
				"This release setup never moves dist-tags; see RELEASE.md.",
		);
	}
	if (command !== "publish" || !version) {
		fail("usage: npm-publish.mjs publish <version> [channel]");
	}

	const pkg = JSON.parse(readFileSync("package.json", "utf8"));
	if (pkg.version !== version) {
		fail(`package.json has version ${pkg.version}, expected ${version}`);
	}

	const npmVersion = npm(["--version"]).stdout.trim();
	if (!atLeast(npmVersion, MIN_NPM)) {
		fail(
			`npm ${npmVersion} cannot publish with trusted publishing; it needs npm ${MIN_NPM} or later`,
		);
	}

	const tag = distTag(channel);
	process.stderr.write(`Publishing ${pkg.name}@${version} under the ${tag} dist-tag with npm ${npmVersion}\n`);
	const publish = spawnSync("npm", ["publish", "--provenance", "--tag", tag], {
		stdio: ["ignore", process.stderr, "inherit"],
	});
	if (publish.error) fail(`could not run npm publish: ${publish.error.message}`);
	if (publish.status !== 0) fail(`npm publish exited with ${publish.status}`);

	process.stdout.write(`${JSON.stringify(releaseInfo(pkg.name, version, channel))}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
