# AGENTS.md

This file describes how to efficiently implement and iterate on this c8ctl plugin as an autonomous coding agent.

## Goal

Build and maintain a plugin that exposes useful commands through `export const commands` in `src/c8ctl-plugin.ts`.

## Plugin Contract

- Plugin entry point: `c8ctl-plugin.js` (root re-export to `dist/c8ctl-plugin.js`)
- Source file: `src/c8ctl-plugin.ts`
- Build output: `dist/c8ctl-plugin.js`
- Required export: `commands` object mapping command name -> async handler
- Optional export: `metadata` object for help descriptions
- Package keywords must include `c8ctl` or `c8ctl-plugin`
- `engines.c8ctl` declares the c8ctl version this plugin needs. It ships as `"*"`
  (any version). Tighten it — e.g. `">=4.0.0-alpha.1"` — as soon as a handler
  starts using a runtime API that older c8ctl versions do not expose: c8ctl then
  refuses the install and disables the commands with an explanation, instead of
  letting them fail somewhere inside this plugin

## Runtime API (available as global `c8ctl`)

Runtime environment object:

- `c8ctl.env.version`
- `c8ctl.env.nodeVersion`
- `c8ctl.env.platform`
- `c8ctl.env.arch`
- `c8ctl.env.cwd`
- `c8ctl.env.rootDir`

Direct compatibility fields:

- `c8ctl.version`
- `c8ctl.nodeVersion`
- `c8ctl.platform`
- `c8ctl.arch`
- `c8ctl.cwd`
- `c8ctl.outputMode`
- `c8ctl.activeProfile`
- `c8ctl.activeTenant`

Methods:

- `c8ctl.createClient(profileFlag?, sdkConfig?)`
- `c8ctl.resolveTenantId(profileFlag?)`
- `c8ctl.getLogger(mode?)`
- `c8ctl.getUserDataDir()`
- `c8ctl.getModelerDataDir()`
- `c8ctl.npm({ args, stdout?, stdio? })`

## Type-checking against the c8ctl that runs the plugin

`c8ctl.createClient()` returns the SDK client (`@camunda8/orchestration-cluster-api`) that the running c8ctl ships. Type-check every SDK call against `@camunda8/cli` (the devDependency, pinned to the c8ctl that scaffolded this plugin), never against a separately installed or pinned SDK: a different SDK version has different signatures, and the mismatch only shows up at runtime.

- Run `npm run typecheck` after every change. A JavaScript plugin keeps `// @ts-check` at the top of each file and types the runtime with `/** @type {import('@camunda8/cli/runtime').C8ctlPluginRuntime} */ (globalThis.c8ctl)`.
- When you raise the `@camunda8/cli` devDependency, raise `engines.c8ctl` with it, and re-run `npm run typecheck`: a c8ctl release that bumps the SDK can change the signatures of SDK calls.

## Development Loop

1. Install dependencies: `npm install`
2. Build plugin: `npm run build` (TypeScript) / type-check: `npm run typecheck`
3. Load from local folder: `c8ctl load plugin --from file://${PWD}`
4. Verify command is available: `c8ctl <plugin>`
5. Execute plugin command: `c8ctl <plugin> <commands>`

## Implementation Guidance

- Keep command handlers focused and composable.
- Use `c8ctl.getLogger()` for output-mode-aware logs.
- Use `c8ctl.createClient()` for Camunda API interactions.
- Use `c8ctl.resolveTenantId()` instead of duplicating tenant fallback logic.
- Use `c8ctl.npm()` instead of spawning npm yourself — a bare `npm` spawn breaks on Windows.
- Prefer clear, actionable error messages.
- Avoid command names that conflict with built-in c8ctl commands.
- For any non-trivial implementation or behavior change, always cross-check against upstream `c8ctl` repository: <https://github.com/camunda/c8ctl> before finalizing

## Quality Checks

Before considering a change complete:

1. Type-check succeeds: `npm run typecheck` (and `npm run build` for a TypeScript plugin)
2. Plugin loads: `c8ctl load plugin --from file://${PWD}`
3. Command appears in help: `c8ctl help`
4. Command executes with expected output

## Minimal Change Policy

- Make the smallest change required for each task.
- Do not add unrelated commands or refactors.
- Keep `metadata.commands` descriptions concise and user-facing.

## Git / GitHub CLI output

- `git` and `gh` commands can invoke a pager and hang waiting for keyboard input (e.g. `q` to quit), which looks like the terminal is stuck. Always disable paging before running commands whose output might exceed a screen:

- Prefix `git` read commands with `--no-pager`, e.g. `git --no-pager log`, `git --no-pager diff`, `git --no-pager show`.
- Pipe `gh` output through `cat`, e.g. `gh pr list | cat`, `gh pr view 123 | cat`, `gh issue list | cat`.
