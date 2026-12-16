# c8ctl site

Landing page and blog for c8ctl, built with [Astro](https://astro.build) (static output, Markdown content collection). Independent of the CLI: own `package.json` and lockfile, excluded from the root lint, typecheck and tests.

## Develop

```bash
cd site
npm ci
npm run dev       # http://localhost:4321/c8ctl/
npm run build     # static output in site/dist
npm run preview
```

Node 22.23.4+ (see `.nvmrc`).

## Base path and host

`SITE_URL` (default `https://camunda.github.io/c8ctl`) and `SITE_BASE` (default `/c8ctl/`) are read in `astro.config.mjs`; all links go through `src/lib/url.ts`. For a root-served host: `SITE_URL=https://example.com SITE_BASE=/ npm run build`.

GitHub Pages is the host; the site is host-agnostic (configurable base path) in case Camunda's GitHub Pages bandwidth limits or hosting policy require a move.

## Design

The site follows [Camunda Brand v4.0](https://github.com/camunda/company-handbook) in dark mode (Developer). It is dark only.

- **Colors:** palette tokens at the top of `src/styles/global.css` (Black, Charcoal, Gray, Camunda Green, Purple, Orange and their soft tints). Use the role tokens (`--bg`, `--text`, `--accent`, …), not raw hex values, and keep text at WCAG AA (4.5:1). Purple `#6967FF` is not a text color on Black or Charcoal; use Soft purple.
- **Type:** Libertinus Serif for headings, Poppins for body, IBM Plex Mono for code. All three are self-hosted through `@fontsource` (no third-party requests) and only weight 400 is loaded; hierarchy comes from size and color, not weight.
- **Shapes:** square corners and square markers everywhere. Primary buttons are Camunda Green, secondary buttons are outlined.
- **Code:** `src/styles/shiki-camunda-dark.mjs` is a palette-only syntax theme for post code blocks.
- **Assets:** `public/camunda-logo-white.svg` (white wordmark, do not recolor or crop its clear space), `public/favicon.svg` (the "C" mark), `public/og-image.png` (social preview, 1200×630) and `src/assets/grid-dark.svg` (the camunda.com dark grid texture).

## Add a post

Create `src/content/blog/YYYY-MM-DD-slug.md`:

```md
---
title: "Post title"
date: 2026-12-14
summary: "One sentence for the index and RSS."
tags: [release]
---
```

Link PRs as `https://github.com/camunda/c8ctl/pull/N`. Mark features that are only in the 4.8 alpha line with "(4.8 alpha)". The feed is `/rss.xml`.

## Weekly digest

`scripts/weekly-digest.mjs` groups the PRs merged and releases published in a window (default: past 7 days) by conventional-commit type and scope and writes `src/content/blog/<date>-this-week-in-c8ctl.md`. It needs `gh` authenticated (`GH_TOKEN`).

```bash
node scripts/weekly-digest.mjs --since 2026-12-07 --dry-run   # print to stdout
node scripts/weekly-digest.mjs --since 2026-12-07 --out /tmp/post.md
```

Flags: `--since`, `--until`, `--repo`, `--out`, `--dry-run`.

`.github/workflows/weekly-digest.yml` runs it and opens a PR. It is disabled: remove `if: false` from the job and uncomment `schedule:` to enable. The repo must allow Actions to create pull requests; PRs opened with `GITHUB_TOKEN` do not trigger other workflows, so use a PAT or app token in `create-pull-request` if the PR needs checks.

## Deploy (GitHub Pages)

`.github/workflows/site.yml` builds on PRs touching `site/**` and deploys on pushes to `main`. One-time setting: repo Settings -> Pages -> Source: GitHub Actions.
