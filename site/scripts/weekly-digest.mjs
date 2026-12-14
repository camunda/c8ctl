#!/usr/bin/env node
// Generates a "This week in c8ctl" post from merged PRs and releases. Needs `gh` (GH_TOKEN in CI).
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: opts } = parseArgs({
	options: {
		repo: { type: "string", default: "camunda/c8ctl" },
		since: { type: "string" }, // YYYY-MM-DD or ISO timestamp; default: 7 days before --until
		until: { type: "string" }, // default: now
		out: { type: "string" }, // output file; default: src/content/blog/<until>-this-week-in-c8ctl.md
		"dry-run": { type: "boolean", default: false }, // print to stdout, write nothing
		help: { type: "boolean", short: "h", default: false },
	},
});

if (opts.help) {
	console.log("Usage: weekly-digest.mjs [--since DATE] [--until DATE] [--repo owner/name] [--out FILE] [--dry-run]");
	process.exit(0);
}

const until = opts.until ? new Date(opts.until) : new Date();
const since = opts.since ? new Date(opts.since) : new Date(until.getTime() - 7 * 864e5);
if (Number.isNaN(+since) || Number.isNaN(+until) || since >= until) {
	console.error("Invalid --since/--until window.");
	process.exit(2);
}
const day = (d) => d.toISOString().slice(0, 10);
const iso = (d) => d.toISOString().replace(/\.\d+Z$/, "Z");

const gh = (args) => execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
const jsonLines = (s) => s.split("\n").filter(Boolean).map((l) => JSON.parse(l));

function fetchPulls() {
	const q = `repo:${opts.repo} is:pr is:merged merged:${iso(since)}..${iso(until)}`;
	const out = gh([
		"-X", "GET", "search/issues", "-f", `q=${q}`, "-f", "per_page=100", "--paginate",
		"--jq", ".items[] | {number, title, body, url: .html_url, user: .user.login, merged: .pull_request.merged_at}",
	]);
	return jsonLines(out).filter((p) => p.merged && new Date(p.merged) >= since && new Date(p.merged) < until);
}

function fetchReleases() {
	const found = [];
	for (let page = 1; ; page++) {
		const batch = jsonLines(
			gh([
				`repos/${opts.repo}/releases?per_page=100&page=${page}`,
				"--jq", ".[] | {tag: .tag_name, url: .html_url, published: .published_at, pre: .prerelease, draft: .draft}",
			]),
		);
		for (const r of batch) {
			const t = new Date(r.published);
			if (!r.draft && t >= since && t < until) found.push(r);
		}
		// The endpoint is not ordered by published_at: read every page.
		if (batch.length < 100) return found;
	}
}

// PR numbers whose squash commit carries a `BREAKING CHANGE:` footer (what semantic-release reads).
const BREAKING_FOOTER = /^BREAKING CHANGE:/m;
function fetchBreakingPrs() {
	const found = new Set();
	for (let page = 1; ; page++) {
		const batch = jsonLines(
			gh([
				`repos/${opts.repo}/commits?since=${iso(since)}&until=${iso(until)}&per_page=100&page=${page}`,
				"--jq", ".[] | {message: .commit.message}",
			]),
		);
		for (const { message } of batch) {
			const n = /^.*\(#(\d+)\)\s*$/.exec(message.split("\n")[0])?.[1];
			if (n && BREAKING_FOOTER.test(message)) found.add(Number(n));
		}
		if (batch.length < 100) return found;
	}
}

// Conventional commit: type(scope)!: subject
const CC = /^(\w+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/s;
const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

function classify(pr, breakingPrs) {
	const m = CC.exec(pr.title.trim());
	const type = m ? m[1].toLowerCase() : "other";
	return { ...pr, type, scope: m?.[2] ?? "", breaking: Boolean(m?.[3]) || breakingPrs.has(pr.number) || BREAKING_FOOTER.test(pr.body ?? ""), subject: escape((m ? m[4] : pr.title).trim()) };
}

const line = (p) =>
	`- ${p.scope ? `**${p.scope}:** ` : ""}${p.subject} ([#${p.number}](${p.url}))`;
const byScope = (a, b) => a.scope.localeCompare(b.scope) || a.number - b.number;
const section = (title, items) =>
	items.length ? `## ${title}\n\n${items.sort(byScope).map(line).join("\n")}\n` : "";

function render(pulls, releases, breakingPrs) {
	const prs = pulls.map((p) => classify(p, breakingPrs));
	const pick = (...types) => prs.filter((p) => types.includes(p.type) && !p.breaking);
	const rest = prs.filter((p) => !p.breaking && !["feat", "fix"].includes(p.type));
	const stable = releases.filter((r) => !r.pre);
	const pre = releases.filter((r) => r.pre).sort((a, b) => new Date(a.published) - new Date(b.published));

	const parts = [];
	if (releases.length) {
		const rl = stable
			.sort((a, b) => new Date(a.published) - new Date(b.published))
			.map((r) => `- [${r.tag}](${r.url}) (${day(new Date(r.published))})`);
		if (pre.length) {
			rl.push(`- ${pre.length} pre-release${pre.length > 1 ? "s" : ""}: [${pre[0].tag}](${pre[0].url})${pre.length > 1 ? ` to [${pre.at(-1).tag}](${pre.at(-1).url})` : ""}`);
		}
		parts.push(`## Releases\n\n${rl.join("\n")}\n`);
	}
	parts.push(section("Breaking changes", prs.filter((p) => p.breaking)));
	parts.push(section("Features", pick("feat")));
	parts.push(section("Fixes", pick("fix")));
	if (rest.length) {
		parts.push(
			`<details>\n<summary>Docs, chores and internals (${rest.length})</summary>\n\n${rest.sort(byScope).map(line).join("\n")}\n\n</details>\n`,
		);
	}
	// Hook: LLM summarisation could rewrite the sections above here; the default is deterministic.
	return parts.filter(Boolean).join("\n");
}

const pulls = fetchPulls();
const releases = fetchReleases();
if (!pulls.length && !releases.length) {
	console.error(`Nothing merged or released in ${day(since)}..${day(until)}; no post generated.`);
	process.exit(0);
}

const title = `This week in c8ctl – ${day(until)}`;
const summary = `${pulls.length} pull request${pulls.length === 1 ? "" : "s"} merged and ${releases.length} release${releases.length === 1 ? "" : "s"} published, ${day(since)} to ${day(until)}.`;
const post = `---
title: ${JSON.stringify(title)}
date: ${day(until)}
summary: ${JSON.stringify(summary)}
tags: [weekly]
---

Merged pull requests and releases in [${opts.repo}](https://github.com/${opts.repo}) from ${day(since)} to ${day(until)}.

${render(pulls, releases, fetchBreakingPrs())}`;

if (opts["dry-run"]) {
	process.stdout.write(post);
} else {
	const out = resolve(opts.out ?? fileURLToPath(new URL(`../src/content/blog/${day(until)}-this-week-in-c8ctl.md`, import.meta.url)));
	mkdirSync(dirname(out), { recursive: true });
	writeFileSync(out, post);
	console.error(`Wrote ${out}`);
}
