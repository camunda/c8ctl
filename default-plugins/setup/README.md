# c8ctl-plugin-setup

Default c8ctl plugin providing the guided first-run setup for local Camunda 8
development.

## Commands

- `c8ctl setup` — the guided wizard: start a local cluster (downloading
  Camunda 8 Run on first run), install Desktop Modeler, create the Rocket
  Launch example, deploy and run it, and set up AI assistant tooling (skills,
  MCP servers). Nothing is installed without a selection or `--yes`.
- `c8ctl setup --yes` — set up the defaults without prompting, including the
  Rocket Launch example.
- `c8ctl setup --remove` — preview and remove setup-managed MCP entries,
  Camunda skills, a c8ctl-managed Desktop Modeler installation, blueprint
  files, and the local cluster: the cluster is stopped, and its runtime
  data and downloaded Camunda 8 Run binaries are deleted.

## Architecture

The wizard orchestrates the commands that own each capability instead of
reimplementing them: `c8ctl cluster start`/`stop` (cluster plugin),
`c8ctl modeler install` (modeler plugin), `c8ctl skills install` (skills
plugin), `c8ctl mcp install` (mcp plugin) and `c8ctl deploy` (core).
Children run pinned to text output. Routine child output is buffered; warnings
remain visible and mark the step `[WARNING]`. Steps that cannot run are marked
`[SKIPPED]` with a reason and follow-up command, including when no supported
AI harness or MCP client is detected. Setup separately consumes versioned
progress events from the cluster and Modeler installers: interactive terminals
update in place, while piped and `--yes` runs print throttled plain updates.
Download updates include the percentage, transferred size, speed, and ETA when
available; other activities show elapsed time. `--quiet` and JSON mode do not
show progress. The final summary and “What's next” block include skipped work.

Before the selection prompt, setup lists what it found: cached Camunda 8 Run
versions, `c8ctl cluster status` plus the local health endpoint, a managed
Modeler (from the `modeler uninstall --dry-run` probe), and detected AI tools.
A healthy cluster on the default ports, whether or not c8ctl started it, and an
installed Modeler end their steps in `[REUSED]`. A failed step prints
`Retry: <command>`; Ctrl+C during a step prints the re-run and retry commands,
then lets the signal end the process.

Removal orchestrates the same owners: the unified preview is built from
shared inspection helpers and a `modeler uninstall --dry-run` probe, and after
one confirmation the actual teardown runs as child commands —
`c8ctl cluster stop --purge` followed by `c8ctl cluster purge`/`delete` per
installed version, `c8ctl mcp uninstall` per harness,
`c8ctl skills uninstall --harness <harness> --yes`, and `c8ctl modeler uninstall`.

## Flags

`--modeler`, `--no-modeler`, `--docs-mcp`, `--remove`, plus
the global `--yes`, `--json`, `--dry-run`, `--quiet`, and `--verbose` flags.

**Exit codes:** `0` when selected steps succeeded, were skipped, or completed
with warnings, or when nothing was installed for lack of a go-ahead; `1` when
arguments failed validation or any step or removal action failed (remaining
eligible steps still ran).
